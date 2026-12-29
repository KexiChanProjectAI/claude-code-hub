import "server-only";

import { logger } from "@/lib/logger";
import { getRedisClient } from "./client";

/**
 * session 范围长上下文档位的会话粘性记录。
 *
 * 同一 API Key、同一会话、同一计费模型一旦命中 scope = "session" 的档位，后续请求即使
 * 未超阈值也沿用该档位计费。每个 (keyId, sessionId) 一个 hash，字段为计费模型名
 * （priority 服务等级使用 "<模型>#priority" 字段，两种服务等级的档位分别记录），
 * 值为档位阈值。生命周期与会话一致：会话每次活动（SessionManager 刷新 TTL）与每次
 * 计费命中都续期 SESSION_TTL。
 *
 * 写入使用 Lua 原子取最大值，并发请求不会把更高的档位覆盖成更低的档位。
 * 会话被终止时写入终止标记：终止前准入的请求不能再把档位写回（终止后重新使用同一
 * sessionId 的请求从零开始）。
 */

export function getSessionTtlSeconds(): number {
  const ttl = Number.parseInt(process.env.SESSION_TTL || "300", 10);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : 300;
}

/**
 * 键包含 API Key ID：客户端可自带 session_id，不同 Key 使用相同 session_id 时互不影响。
 * {keyId:sessionId} 为 Redis Cluster hash tag：档位 hash 与终止标记落在同一 slot，
 * 可在同一 Lua 脚本中原子访问。
 */
export function getLongContextSessionTierKey(keyId: number | string, sessionId: string): string {
  return `long_context_tier:{${keyId}:${sessionId}}`;
}

/**
 * 会话终止标记（值为终止时刻毫秒），独立的 key 与独立的 TTL（不受会话活动续期影响）：
 * 拒绝终止前准入的请求迟到的档位写入。
 */
export function getLongContextSessionTierTombstoneKey(
  keyId: number | string,
  sessionId: string
): string {
  return `${getLongContextSessionTierKey(keyId, sessionId)}:terminated`;
}

/** 终止标记保留时长：覆盖终止前已准入、仍在进行中的长请求 */
export const LONG_CONTEXT_TIER_TOMBSTONE_TTL_SECONDS = 6 * 60 * 60;

/** hash 字段：普通请求为模型名，priority 请求为 "<模型>#priority" */
export function getLongContextSessionTierField(modelName: string, priority: boolean): string {
  return priority ? `${modelName}#priority` : modelName;
}

function getClient() {
  return getRedisClient({ allowWhenRateLimitDisabled: true });
}

function parseThreshold(raw: unknown): number | null {
  if (raw == null) return null;
  const text = String(raw);
  if (!/^\d+$/.test(text)) return null;
  const threshold = Number(text);
  return Number.isSafeInteger(threshold) && threshold > 0 ? threshold : null;
}

/**
 * 档位生效时刻字段："<字段>|activated:<阈值>"，值为第一次越过该档位的请求的计费时刻（毫秒，取最早值）。
 * 计费时只沿用在本请求计费时刻之前（含）已生效的档位：迟到结算的请求不会被之后才越过阈值的请求追溯加价。
 */
const ACTIVATION_FIELD_SEPARATOR = "|activated:";

export function getLongContextSessionTierActivationField(field: string, threshold: number): string {
  return `${field}${ACTIVATION_FIELD_SEPARATOR}${Math.floor(threshold)}`;
}

function parseTimestamp(raw: unknown): number | null {
  if (raw == null) return null;
  const value = Number(String(raw));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export interface LongContextSessionTierReadOptions {
  /** 请求准入时刻：会话在该时刻之后（或同时）被终止时，记录属于终止后的新会话，全部忽略 */
  admittedAtMs?: number;
  /** 请求计费时刻：只返回在此时刻之前（含）已生效的档位；缺省时不按生效时刻过滤 */
  asOfMs?: number;
}

/** 会话档位候选：阈值与生效时刻（null 表示缺少生效时刻记录的旧数据，视为一直有效） */
export interface LongContextSessionTierEntry {
  threshold: number;
  activatedAt: number | null;
}

/** 从 hash 内容中提取某字段的全部档位记录（记录的最高档位与有生效时刻记录的各档位） */
export function extractLongContextSessionTierEntries(
  hash: Record<string, unknown>,
  field: string
): LongContextSessionTierEntry[] {
  const prefix = `${field}${ACTIVATION_FIELD_SEPARATOR}`;
  const activations = new Map<number, number>();
  for (const [key, value] of Object.entries(hash)) {
    if (!key.startsWith(prefix)) continue;
    const threshold = parseThreshold(key.slice(prefix.length));
    const activatedAt = parseTimestamp(value);
    if (threshold !== null && activatedAt !== null) activations.set(threshold, activatedAt);
  }
  const entries: LongContextSessionTierEntry[] = [...activations].map(
    ([threshold, activatedAt]) => ({ threshold, activatedAt })
  );
  const stored = parseThreshold(hash[field]);
  if (stored !== null && !activations.has(stored)) {
    entries.push({ threshold: stored, activatedAt: null });
  }
  return entries;
}

/** 档位记录在 asOfMs 时是否已生效（缺少生效时刻的旧记录视为已生效） */
export function isLongContextSessionTierActive(
  entry: LongContextSessionTierEntry,
  asOfMs: number | undefined
): boolean {
  return asOfMs === undefined || entry.activatedAt === null || entry.activatedAt <= asOfMs;
}

/**
 * 读取会话已记录的档位记录（按字段，与 fields 一一对应），不按生效时刻过滤。
 * 无记录或 Redis 不可用时为空数组。
 */
export async function getLongContextSessionTierEntries(
  keyId: number | string,
  sessionId: string,
  fields: readonly string[],
  options: Pick<LongContextSessionTierReadOptions, "admittedAtMs"> = {}
): Promise<LongContextSessionTierEntry[][]> {
  const empty = fields.map(() => [] as LongContextSessionTierEntry[]);
  if (fields.length === 0) return empty;
  const redis = getClient();
  if (!redis) return empty;
  const { admittedAtMs } = options;
  try {
    const [raw, terminatedRaw] = await Promise.all([
      redis.hgetall(getLongContextSessionTierKey(keyId, sessionId)),
      admittedAtMs != null && Number.isFinite(admittedAtMs)
        ? redis.get(getLongContextSessionTierTombstoneKey(keyId, sessionId))
        : Promise.resolve(null),
    ]);
    const terminatedAt = terminatedRaw == null ? Number.NaN : Number(terminatedRaw);
    if (admittedAtMs != null && Number.isFinite(terminatedAt) && terminatedAt >= admittedAtMs) {
      return empty;
    }
    const hash = (raw ?? {}) as Record<string, unknown>;
    return fields.map((field) => extractLongContextSessionTierEntries(hash, field));
  } catch (error) {
    logger.warn("[LongContextSessionTier] Failed to read from Redis", {
      fields,
      error: error instanceof Error ? error.message : String(error),
    });
    return empty;
  }
}

/**
 * 读取会话已记录的候选档位阈值（按字段，与 fields 一一对应）：只返回在 asOfMs 时已生效的档位。
 * 无记录或 Redis 不可用时为空数组。
 */
export async function getLongContextSessionTierCandidates(
  keyId: number | string,
  sessionId: string,
  fields: readonly string[],
  options: LongContextSessionTierReadOptions = {}
): Promise<number[][]> {
  const asOfMs =
    options.asOfMs != null && Number.isFinite(options.asOfMs) ? options.asOfMs : undefined;
  const entries = await getLongContextSessionTierEntries(keyId, sessionId, fields, {
    admittedAtMs: options.admittedAtMs,
  });
  return entries.map((list) => [
    ...new Set(
      list
        .filter((entry) => isLongContextSessionTierActive(entry, asOfMs))
        .map((entry) => entry.threshold)
    ),
  ]);
}

/**
 * 读取会话已记录的档位阈值（按字段，与 fields 一一对应）；无记录或 Redis 不可用时为 null。
 * 给出 admittedAtMs 时，若会话在该时刻之后（或同时）被终止，记录属于终止后的新会话，全部视为 null。
 */
export async function getLongContextSessionTiers(
  keyId: number | string,
  sessionId: string,
  fields: readonly string[],
  admittedAtMs?: number
): Promise<Array<number | null>> {
  const candidates = await getLongContextSessionTierCandidates(keyId, sessionId, fields, {
    admittedAtMs,
  });
  return candidates.map((list) => (list.length > 0 ? Math.max(...list) : null));
}

/** 读取单个字段（模型名或 "<模型>#priority"） */
export async function getLongContextSessionTier(
  keyId: number | string,
  sessionId: string,
  field: string
): Promise<number | null> {
  const [threshold] = await getLongContextSessionTiers(keyId, sessionId, [field]);
  return threshold ?? null;
}

// KEYS[1] = hash key; KEYS[2] = 终止标记 key（同一 hash tag）
// ARGV[1] = field; ARGV[2] = threshold; ARGV[3] = ttl seconds;
// ARGV[4] = 当前配置中有效的 session 档位阈值（逗号分隔）。已记录值不在其中（档位被删改）时视为无效。
// ARGV[5] = 请求准入时刻（毫秒）。终止标记晚于（或等于）准入时刻时不写入，只返回计算结果。
// ARGV[6] = 请求计费时刻（毫秒）。返回值只取在该时刻之前（含）已生效的档位（缺少生效时刻的旧记录
//           视为已生效）。为空时不记录、不过滤。
// ARGV[7] = 本请求自身越过的 session 档位阈值（逗号分隔）：各自记 ARGV[6] 为生效时刻（取最早值）。
//           仅因粘性沿用而续期的档位不记录生效时刻。
// ARGV[8] = 已知的档位生效时刻（"阈值:毫秒" 逗号分隔，来自准入快照 / 已读记录）：记录过期后恢复时
//           带回原始生效时刻（取最早值）。
const SAVE_MAX_SCRIPT = `
local sep = "${ACTIVATION_FIELD_SEPARATOR}"
local current = tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or "0") or 0
local valid = false
for threshold in string.gmatch(ARGV[4] or "", "[^,]+") do
  if tonumber(threshold) == current then valid = true end
end
if not valid then current = 0 end
local own = tonumber(ARGV[2])
local next = own
if current > next then next = current end
local terminatedAt = tonumber(redis.call("GET", KEYS[2]) or "")
local admittedAt = tonumber(ARGV[5] or "")
if terminatedAt and (not admittedAt or terminatedAt >= admittedAt) then
  -- 已终止：记录属于终止后的新会话，既不写入也不并入其值
  return string.format("%d", own)
end
redis.call("HSET", KEYS[1], ARGV[1], string.format("%d", next))
local at = tonumber(ARGV[6] or "")
if at then
  for crossed in string.gmatch(ARGV[7] or "", "[^,]+") do
    local crossedField = ARGV[1] .. sep .. crossed
    local previous = tonumber(redis.call("HGET", KEYS[1], crossedField) or "")
    if not previous or at < previous then
      redis.call("HSET", KEYS[1], crossedField, ARGV[6])
    end
  end
  for pair in string.gmatch(ARGV[8] or "", "[^,]+") do
    local threshold, activatedAt = string.match(pair, "^(%d+):(%d+)$")
    if threshold then
      local knownField = ARGV[1] .. sep .. threshold
      local previous = tonumber(redis.call("HGET", KEYS[1], knownField) or "")
      if not previous or tonumber(activatedAt) < previous then
        redis.call("HSET", KEYS[1], knownField, activatedAt)
      end
    end
  end
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
if not at then return string.format("%d", next) end
local result = own
for threshold in string.gmatch(ARGV[4] or "", "[^,]+") do
  local t = tonumber(threshold)
  if t and t > result then
    local activatedAt = tonumber(redis.call("HGET", KEYS[1], ARGV[1] .. sep .. threshold) or "")
    if activatedAt then
      if activatedAt <= at then result = t end
    elseif t == next then
      result = t
    end
  end
end
return string.format("%d", result)
`;

/**
 * 记录（或续期）会话命中的 session 档位阈值，保留已记录值与新值中的较大者；
 * 已记录值不在 validThresholds 中（配置已删改该档位）时直接覆盖。
 * admittedAtMs 为请求准入时刻：会话在其后被终止时不写入。
 * billedAtMs 为请求计费时刻：返回值只计入在此之前已生效的档位；crossedThresholds 为本请求自身
 * 越过的档位，各自以 billedAtMs 记为生效时刻（取最早值）；knownActivations 为已知的
 * [阈值, 生效时刻]，记录过期后恢复时带回原始生效时刻。
 * 返回生效阈值；失败只记日志并返回 null。
 */
export async function saveLongContextSessionTier(
  keyId: number | string,
  sessionId: string,
  field: string,
  thresholdTokens: number,
  validThresholds: readonly number[] = [thresholdTokens],
  admittedAtMs?: number,
  billedAtMs?: number,
  crossedThresholds: readonly number[] = [],
  knownActivations: ReadonlyArray<readonly [number, number]> = []
): Promise<number | null> {
  const redis = getClient();
  if (!redis) return null;
  try {
    const result = await redis.eval(
      SAVE_MAX_SCRIPT,
      2,
      getLongContextSessionTierKey(keyId, sessionId),
      getLongContextSessionTierTombstoneKey(keyId, sessionId),
      field,
      String(Math.floor(thresholdTokens)),
      String(getSessionTtlSeconds()),
      validThresholds.map((threshold) => String(Math.floor(threshold))).join(","),
      admittedAtMs != null && Number.isFinite(admittedAtMs) ? String(Math.floor(admittedAtMs)) : "",
      billedAtMs != null && Number.isFinite(billedAtMs) && billedAtMs >= 0
        ? String(Math.floor(billedAtMs))
        : "",
      crossedThresholds
        .filter((threshold) => validThresholds.includes(threshold))
        .map((threshold) => String(Math.floor(threshold)))
        .join(","),
      knownActivations
        .filter(
          ([threshold, activatedAt]) =>
            validThresholds.includes(threshold) && Number.isFinite(activatedAt) && activatedAt >= 0
        )
        .map(([threshold, activatedAt]) => `${Math.floor(threshold)}:${Math.floor(activatedAt)}`)
        .join(",")
    );
    return parseThreshold(result);
  } catch (error) {
    logger.warn("[LongContextSessionTier] Failed to save to Redis", {
      field,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function isRateLimitRedisDisabled(): boolean {
  const raw = process.env.ENABLE_RATE_LIMIT?.trim();
  return raw === "false" || raw === "0";
}

/**
 * 会话活动时续期 session 档位记录。限流开启时由 SessionManager 的 TTL 刷新流水线一并续期；
 * 限流关闭时 SessionManager 不使用 Redis，这里单独续期（键不存在时为 no-op）。
 */
export async function touchLongContextSessionTier(
  keyId: number | string,
  sessionId: string
): Promise<void> {
  if (!isRateLimitRedisDisabled()) return;
  const redis = getClient();
  if (!redis) return;
  try {
    await redis.expire(getLongContextSessionTierKey(keyId, sessionId), getSessionTtlSeconds());
  } catch (error) {
    logger.warn("[LongContextSessionTier] Failed to renew TTL", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 请求准入时读取会话已记录的全部 session 档位（字段 = 计费模型，值 = 档位记录及生效时刻），并按需续期。
 * 长请求计费时记录可能已过期，计费时与准入快照合并，避免会话在请求进行中“掉档”。
 * admittedAtMs 为请求准入时刻：会话在其后被终止时返回空表。Redis 不可用或失败时返回空表。
 */
export async function snapshotLongContextSessionTiers(
  keyId: number | string,
  sessionId: string,
  admittedAtMs?: number
): Promise<Map<string, LongContextSessionTierEntry[]>> {
  const snapshot = new Map<string, LongContextSessionTierEntry[]>();
  const redis = getClient();
  if (!redis) return snapshot;
  try {
    // 会话在本请求准入之后（或同时）被终止：记录属于终止后的新会话，既不快照也不续期
    if (admittedAtMs != null && Number.isFinite(admittedAtMs)) {
      const terminatedRaw = await redis.get(
        getLongContextSessionTierTombstoneKey(keyId, sessionId)
      );
      const terminatedAt = terminatedRaw == null ? Number.NaN : Number(terminatedRaw);
      if (Number.isFinite(terminatedAt) && terminatedAt >= admittedAtMs) return snapshot;
    }
  } catch (error) {
    logger.warn("[LongContextSessionTier] Failed to read termination marker", {
      error: error instanceof Error ? error.message : String(error),
    });
    return snapshot;
  }
  await touchLongContextSessionTier(keyId, sessionId);
  try {
    const raw = (await redis.hgetall(getLongContextSessionTierKey(keyId, sessionId))) ?? {};
    const fields = new Set<string>();
    for (const key of Object.keys(raw)) {
      const index = key.indexOf(ACTIVATION_FIELD_SEPARATOR);
      fields.add(index >= 0 ? key.slice(0, index) : key);
    }
    for (const field of fields) {
      const entries = extractLongContextSessionTierEntries(raw, field);
      if (entries.length > 0) snapshot.set(field, entries);
    }
  } catch (error) {
    logger.warn("[LongContextSessionTier] Failed to snapshot from Redis", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return snapshot;
}

/**
 * 会话终止：清除已记录的档位并写入终止标记（加入调用方的 Redis 流水线）。
 * 终止前准入、仍在进行中的请求之后不能再把档位写回。
 */
export function appendLongContextSessionTierTermination(
  pipeline: {
    del(key: string): unknown;
    set(key: string, value: string, mode: "EX", seconds: number): unknown;
  },
  keyId: number | string,
  sessionId: string,
  terminatedAtMs: number = Date.now()
): void {
  pipeline.del(getLongContextSessionTierKey(keyId, sessionId));
  pipeline.set(
    getLongContextSessionTierTombstoneKey(keyId, sessionId),
    String(Math.floor(terminatedAtMs)),
    "EX",
    LONG_CONTEXT_TIER_TOMBSTONE_TTL_SECONDS
  );
}
