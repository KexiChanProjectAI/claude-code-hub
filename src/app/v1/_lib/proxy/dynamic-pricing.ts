import {
  getLongContextSessionTierEntries,
  getLongContextSessionTierField,
  isLongContextSessionTierActive,
  type LongContextSessionTierEntry,
  saveLongContextSessionTier,
  snapshotLongContextSessionTiers,
} from "@/lib/redis/long-context-session-tier";
import {
  getLongContextTriggerInputTokens,
  getZeroCostEvidence,
  type LongContextPricingMatch,
  matchFlatLongContextThreshold,
  matchLongContextPricing,
  type ResolvedLongContextPricing,
  resolveCrossedSessionTiers,
  resolveLongContextPricingTiers,
  resolveSessionTierToPersist,
  splitCacheCreationTokens,
} from "@/lib/utils/cost-calculation";
import type { Decimal } from "@/lib/utils/currency";
import { matchTimeBasedPricing, type ResolvedTimeBasedPricing } from "@/lib/utils/dynamic-pricing";
import type { ModelPriceData } from "@/types/model-price";
import type { ProxySession } from "./session";

type UsageForPricing = Parameters<typeof getLongContextTriggerInputTokens>[0];

/** 一次请求生效的动态定价（阶梯 + 分时），同一请求内所有费用计算共用 */
export interface DynamicPricing {
  longContextMatch: LongContextPricingMatch | null;
  longContextPricing: ResolvedLongContextPricing | null;
  timeBasedPricing: ResolvedTimeBasedPricing | null;
  billedAt: Date;
  /** 价格含按次请求费（计入输入桶，受分时输入倍率影响） */
  requestFeeApplied?: boolean;
  /** 未命中结构化档位、由旧版平铺 200K/272K 价计费时的平铺阈值（仅用于审计） */
  flatLongContextThresholdTokens?: number | null;
}

export const NO_DYNAMIC_PRICING: DynamicPricing = Object.freeze({
  longContextMatch: null,
  longContextPricing: null,
  timeBasedPricing: null,
  billedAt: new Date(0),
  requestFeeApplied: false,
  flatLongContextThresholdTokens: null,
}) as DynamicPricing;

export interface ResolveDynamicPricingOptions {
  /**
   * hedge 落败的尝试：可能与胜者共用同一个 ProxySession 对象。它使用自己的完成时刻，
   * 不读写会话级缓存与完成时刻，也不改写 session 粘性档位（只读取）。
   */
  hedgeLoser?: boolean;
  /** 显式的完成时刻（例如 hedge 落败尝试排空完成的时刻） */
  completedAt?: Date;
  /** 是否按 priority 服务等级计费 */
  priorityServiceTierApplied?: boolean;
  /**
   * hedge 落败尝试所属的请求行 ID：落败者只沿用本次请求之前已记录的 session 档位，
   * 不受同一请求胜者刚写入的档位影响。
   */
  messageRequestId?: number;
}

// 每个请求在写入 session 档位之前读到的原始候选值（普通与 priority 两个字段、Redis 与准入快照，
// 未按服务等级过滤），供同一请求的 hedge 落败者使用：落败者可能与胜者服务等级不同，按自己的
// 有效档位过滤。按时间过期（落败者排空可能晚于胜者数分钟），并设硬上限防止内存无界增长。
const PRE_REQUEST_STICKY_TTL_MS = 30 * 60 * 1000;
const PRE_REQUEST_STICKY_LIMIT = 50_000;
interface PreRequestSticky {
  candidates: LongContextSessionTierEntry[];
  at: number;
  /** 胜者的计费时刻与自身越过的档位：落败者读取实时记录时排除胜者自己写入的生效记录 */
  winnerBilledAtMs: number | null;
  winnerCrossed: number[];
}
const preRequestStickyByRequest = new Map<string, PreRequestSticky>();

function preRequestStickyKey(messageRequestId: number, modelName: string): string {
  return `${messageRequestId}|${modelName}`;
}

function prunePreRequestSticky(now: number): void {
  // Map 按插入顺序迭代，插入时间单调，遇到第一个未过期的即可停止
  for (const [key, entry] of preRequestStickyByRequest) {
    if (now - entry.at < PRE_REQUEST_STICKY_TTL_MS) break;
    preRequestStickyByRequest.delete(key);
  }
  while (preRequestStickyByRequest.size >= PRE_REQUEST_STICKY_LIMIT) {
    const oldest = preRequestStickyByRequest.keys().next().value;
    if (oldest === undefined) break;
    preRequestStickyByRequest.delete(oldest);
  }
}

function rememberPreRequestSticky(
  messageRequestId: number | undefined,
  modelName: string,
  candidates: readonly LongContextSessionTierEntry[],
  winnerBilledAtMs: number,
  winnerCrossed: readonly number[]
): void {
  if (messageRequestId == null) return;
  const key = preRequestStickyKey(messageRequestId, modelName);
  if (preRequestStickyByRequest.has(key)) return;
  const now = Date.now();
  prunePreRequestSticky(now);
  preRequestStickyByRequest.set(key, {
    candidates: candidates.map((entry) => ({ ...entry })),
    at: now,
    winnerBilledAtMs,
    winnerCrossed: [...winnerCrossed],
  });
}

function readPreRequestSticky(
  messageRequestId: number,
  modelName: string
): PreRequestSticky | null {
  const entry = preRequestStickyByRequest.get(preRequestStickyKey(messageRequestId, modelName));
  if (!entry) return null;
  if (Date.now() - entry.at >= PRE_REQUEST_STICKY_TTL_MS) return null;
  return entry;
}

/** 仅供测试：清空落败者快照 */
export function resetPreRequestStickyForTests(): void {
  preRequestStickyByRequest.clear();
}

// 请求准入时的 session 档位快照：读取进行中时按 ProxySession 保存 Promise；读取完成后
// 写入 session.admissionStickyTiers（随 edge 快照跨 worker 往返，hedge 影子会话随对象复制）
const pendingAdmissionStickyBySession = new WeakMap<ProxySession, Promise<void>>();

/**
 * 请求准入（确定 sessionId 后）调用：续期并快照会话已记录的 session 档位。
 * 计费时取 Redis 当前值与快照中的较大者，长请求期间记录过期也不会掉档。
 */
export function captureAdmissionStickyTiers(
  session: ProxySession,
  keyId: number | string,
  sessionId: string
): void {
  session.admissionStickyTiers = null;
  const pending = snapshotLongContextSessionTiers(keyId, sessionId, session.startTime)
    .catch(() => new Map<string, LongContextSessionTierEntry[]>())
    .then((tiers) => {
      session.admissionStickyTiers = {
        keyId,
        sessionId,
        tiers: [...tiers].flatMap(([field, entries]) =>
          entries.map(
            (entry) =>
              [field, entry.threshold, entry.activatedAt] as [string, number, number | null]
          )
        ),
      };
    });
  pendingAdmissionStickyBySession.set(session, pending);
}

/** 等待准入快照读取完成（edge decide 在持久化会话快照前调用） */
export async function settleAdmissionStickyTiers(session: ProxySession): Promise<void> {
  await pendingAdmissionStickyBySession.get(session);
}

/** hedge 影子会话：共享父会话尚未完成的准入快照读取 */
export function shareAdmissionStickyTiers(from: ProxySession, to: ProxySession): void {
  const pending = pendingAdmissionStickyBySession.get(from);
  to.admissionStickyTiers = from.admissionStickyTiers;
  if (!pending) return;
  pendingAdmissionStickyBySession.set(
    to,
    pending.then(() => {
      to.admissionStickyTiers = from.admissionStickyTiers;
    })
  );
}

async function readAdmissionSticky(
  session: ProxySession,
  identity: { keyId: number | string; sessionId: string },
  modelName: string
): Promise<LongContextSessionTierEntry[]> {
  await pendingAdmissionStickyBySession.get(session);
  const snapshot = session.admissionStickyTiers;
  if (
    !snapshot ||
    String(snapshot.keyId) !== String(identity.keyId) ||
    snapshot.sessionId !== identity.sessionId
  ) {
    return [];
  }
  return snapshot.tiers
    .filter(([model]) => model === modelName)
    .map(([, threshold, activatedAt]) => ({
      threshold,
      activatedAt: typeof activatedAt === "number" ? activatedAt : null,
    }));
}

const completedAtBySession = new WeakMap<ProxySession, Date>();
const resolvedBySession = new WeakMap<ProxySession, Map<string, Promise<DynamicPricing>>>();

/** 有效的完成时刻：真实 Date 且为正的有限时间戳（0 / 负数 / NaN 视为未知） */
function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime()) && value.getTime() > 0;
}

/**
 * 记录上游响应完成时刻（流结束 / 非流响应体读完 / edge 上报的 endedAt）。
 * 只记录第一次，之后的调用不会覆盖。
 */
export function markResponseCompletedAt(
  session: ProxySession,
  at: Date | number = new Date()
): void {
  if (completedAtBySession.has(session)) return;
  if (typeof at === "number" && !(Number.isFinite(at) && at > 0)) return;
  const date = at instanceof Date ? at : new Date(at);
  if (isValidDate(date)) completedAtBySession.set(session, date);
}

/**
 * 请求的计费时刻：优先使用已记录的响应完成时刻；未记录时取第一次计费的当前时间，
 * 之后同一请求复用，避免多次计算（落库、限流、Langfuse）跨过分时窗口边界而不一致。
 */
export function getBillingCompletedAt(session: ProxySession): Date {
  let completedAt = completedAtBySession.get(session);
  if (!completedAt) {
    completedAt = new Date();
    completedAtBySession.set(session, completedAt);
  }
  return completedAt;
}

/**
 * session 粘性档位的会话标识：(API Key ID, sessionId)。
 * hedge/discovery 影子会话清空了 sessionId，回退到种子。缺少任一部分时不做粘性。
 */
function getStickySessionIdentity(
  session: ProxySession
): { keyId: number | string; sessionId: string } | null {
  const keyId = session.authState?.key?.id;
  const sessionId = session.sessionId ?? session.upstreamSessionSeed ?? null;
  if (keyId == null || !sessionId) return null;
  return { keyId, sessionId };
}

interface ResolveContext {
  billedAt: Date;
  hedgeLoser: boolean;
  priorityServiceTierApplied: boolean;
  messageRequestId: number | undefined;
}

/**
 * 读取会话粘性档位的原始候选记录（含生效时刻）：Redis 当前值与准入快照，普通与 priority 两个字段
 * 都读取（两种服务等级分别记录；priority 请求越过的仅 priority 档位不会抹掉普通请求已获得的档位）。
 * hedge 落败者优先使用胜者写入前记录的候选值。未按生效时刻过滤：调用方按各自的计费时刻过滤。
 */
async function readStickyEntries(
  session: ProxySession,
  identity: { keyId: number | string; sessionId: string },
  modelName: string,
  context: ResolveContext
): Promise<LongContextSessionTierEntry[]> {
  const fields = [
    getLongContextSessionTierField(modelName, false),
    getLongContextSessionTierField(modelName, true),
  ];
  const [stored, ...admission] = await Promise.all([
    // 会话在本请求准入之后被终止时，Redis 中的档位属于终止后的新会话，不读取
    getLongContextSessionTierEntries(identity.keyId, identity.sessionId, fields, {
      admittedAtMs: session.startTime,
    }),
    ...fields.map((field) => readAdmissionSticky(session, identity, field)),
  ]);
  const live = [
    ...(stored as LongContextSessionTierEntry[][]).flat(),
    ...(admission as LongContextSessionTierEntry[][]).flat(),
  ];
  if (!context.hedgeLoser || context.messageRequestId == null) return live;
  const snapshot = readPreRequestSticky(context.messageRequestId, modelName);
  if (!snapshot) return live;
  // hedge 落败者：胜者写入前的记录，加上其他请求之后写入的实时记录；排除同一请求胜者自己
  // 越过并写入的生效记录（胜者自身越过、生效时刻等于胜者计费时刻或未知）。胜者可能把已有记录的
  // 生效时刻提前到自己的计费时刻，写入前的原始记录仍由快照提供
  const fromOthers = live.filter(
    (entry) =>
      !snapshot.winnerCrossed.includes(entry.threshold) ||
      (entry.activatedAt !== null && entry.activatedAt !== snapshot.winnerBilledAtMs)
  );
  return [...snapshot.candidates, ...fromOthers];
}

/**
 * 只沿用在本请求计费时刻之前（含）已生效的档位：迟到结算的请求不被之后才越过阈值的请求追溯加价
 */
function activeStickyThresholds(
  entries: readonly LongContextSessionTierEntry[],
  billedAt: Date
): number[] {
  const asOfMs = billedAt.getTime();
  return [
    ...new Set(
      entries
        .filter((entry) => isLongContextSessionTierActive(entry, asOfMs))
        .map((entry) => entry.threshold)
    ),
  ];
}

/** 当前服务等级下仍有效、且在计费时刻已生效的档位的已知生效时刻（每个阈值取最早值） */
function knownActivations(
  entries: readonly LongContextSessionTierEntry[],
  validThresholds: readonly number[],
  billedAt: Date
): Array<[number, number]> {
  const asOfMs = billedAt.getTime();
  const earliest = new Map<number, number>();
  for (const entry of entries) {
    if (entry.activatedAt === null || entry.activatedAt > asOfMs) continue;
    if (!validThresholds.includes(entry.threshold)) continue;
    const current = earliest.get(entry.threshold);
    if (current === undefined || entry.activatedAt < current) {
      earliest.set(entry.threshold, entry.activatedAt);
    }
  }
  return [...earliest];
}

/** 只保留当前服务等级下仍存在的档位，取最大值：已删除的更高档位不能遮住仍有效的较低档位 */
function pickStickyThreshold(
  candidates: readonly number[],
  validThresholds: readonly number[]
): number | null {
  const valid = candidates.filter((threshold) => validThresholds.includes(threshold));
  return valid.length > 0 ? Math.max(...valid) : null;
}

/** 当前服务等级下可解析出的 session 档位阈值 */
function collectValidSessionThresholds(priceData: ModelPriceData, priority: boolean): number[] {
  return resolveLongContextPricingTiers(priceData, priority)
    .filter((tier) => tier.scope === "session")
    .map((tier) => tier.thresholdTokens);
}

async function resolveUncached(
  session: ProxySession,
  usage: UsageForPricing,
  priceData: ModelPriceData,
  modelName: string,
  context: ResolveContext
): Promise<DynamicPricing> {
  const { billedAt } = context;
  const timeBasedPricing = matchTimeBasedPricing(priceData, billedAt);

  const tiers = resolveLongContextPricingTiers(priceData, context.priorityServiceTierApplied);
  const ownPriority = context.priorityServiceTierApplied;
  // 普通与 priority 两种服务等级的 session 档位分别记录
  const validByMode = new Map<boolean, number[]>([
    [ownPriority, collectValidSessionThresholds(priceData, ownPriority)],
    [!ownPriority, collectValidSessionThresholds(priceData, !ownPriority)],
  ]);
  const hasSessionTier = [...validByMode.values()].some((thresholds) => thresholds.length > 0);
  const identity = hasSessionTier ? getStickySessionIdentity(session) : null;

  const validThresholds = validByMode.get(ownPriority) ?? [];
  const stickyEntries = identity
    ? await readStickyEntries(session, identity, modelName, context)
    : [];
  const stickyCandidates = activeStickyThresholds(stickyEntries, billedAt);
  let sessionStickyThresholdTokens = pickStickyThreshold(stickyCandidates, validThresholds);

  if (identity && !context.hedgeLoser) {
    const crossedByMode = new Map(
      [...validByMode.keys()].map((priority) => [
        priority,
        resolveCrossedSessionTiers(usage, priceData, priority),
      ])
    );
    rememberPreRequestSticky(
      session.messageContext?.id,
      modelName,
      stickyEntries,
      billedAt.getTime(),
      [...new Set([...crossedByMode.values()].flat())]
    );
    // 与最终计费命中哪一档无关：按两种服务等级分别记录本次越过的最高 session 档位（并续期
    // 已有记录）。priority 请求越过的公共档位同样记入普通字段，反之亦然。
    for (const [priority, thresholds] of validByMode) {
      if (thresholds.length === 0) continue;
      const toPersist = resolveSessionTierToPersist(
        usage,
        priceData,
        pickStickyThreshold(stickyCandidates, thresholds),
        priority
      );
      if (toPersist === null) continue;
      const effective = await saveLongContextSessionTier(
        identity.keyId,
        identity.sessionId,
        getLongContextSessionTierField(modelName, priority),
        toPersist,
        thresholds,
        // 准入时刻：会话在请求进行中被终止时不写回
        session.startTime,
        // 计费时刻：返回值不含之后才生效的档位
        billedAt.getTime(),
        // 本请求自身越过的档位记录生效时刻；仅因粘性沿用而续期的档位不记录
        crossedByMode.get(priority) ?? [],
        // 记录过期后由准入快照恢复时，带回已知的原始生效时刻
        knownActivations(stickyEntries, thresholds, billedAt)
      );
      // 并发请求可能已写入更高的档位，以 Redis 中的结果为准
      if (priority === ownPriority && effective !== null) {
        sessionStickyThresholdTokens = effective;
      }
    }
  }

  const longContextMatch =
    tiers.length > 0
      ? matchLongContextPricing(usage, priceData, {
          sessionStickyThresholdTokens,
          priorityServiceTierApplied: context.priorityServiceTierApplied,
        })
      : null;

  return {
    longContextMatch,
    longContextPricing: longContextMatch?.pricing ?? null,
    timeBasedPricing,
    billedAt,
    flatLongContextThresholdTokens: longContextMatch
      ? null
      : matchFlatLongContextThreshold(usage, priceData, context.priorityServiceTierApplied),
    requestFeeApplied:
      typeof priceData.input_cost_per_request === "number" &&
      Number.isFinite(priceData.input_cost_per_request) &&
      priceData.input_cost_per_request > 0,
  };
}

/**
 * 解析一次请求的动态定价。同一 session、同一模型与同一输入规模只解析一次。
 */
export function resolveDynamicPricing(
  session: ProxySession,
  usage: UsageForPricing,
  resolvedPricing: {
    resolvedModelName: string;
    /** 命中价格记录的模型名：别名 / 大小写回退命中同一记录的请求共用 session 档位 */
    billingModelName?: string | null;
    resolvedPricingProviderKey?: string | null;
    priceData: ModelPriceData;
  },
  options: ResolveDynamicPricingOptions = {}
): Promise<DynamicPricing> {
  const billingModelName = resolvedPricing.billingModelName || resolvedPricing.resolvedModelName;
  if (options.hedgeLoser) {
    const completedAt = isValidDate(options.completedAt) ? options.completedAt : new Date();
    return resolveUncached(session, usage, resolvedPricing.priceData, billingModelName, {
      billedAt: completedAt,
      hedgeLoser: true,
      priorityServiceTierApplied: options.priorityServiceTierApplied === true,
      messageRequestId: options.messageRequestId,
    });
  }

  if (isValidDate(options.completedAt)) {
    markResponseCompletedAt(session, options.completedAt);
  }

  const cacheKey = [
    billingModelName,
    resolvedPricing.resolvedPricingProviderKey ?? "",
    getLongContextTriggerInputTokens(usage),
    options.priorityServiceTierApplied === true ? "priority" : "",
  ].join("|");
  let perSession = resolvedBySession.get(session);
  if (!perSession) {
    perSession = new Map();
    resolvedBySession.set(session, perSession);
  }
  const cached = perSession.get(cacheKey);
  if (cached) return cached;

  const pending = resolveUncached(session, usage, resolvedPricing.priceData, billingModelName, {
    billedAt: getBillingCompletedAt(session),
    hedgeLoser: false,
    priorityServiceTierApplied: options.priorityServiceTierApplied === true,
    messageRequestId: session.messageContext?.id,
  });
  perSession.set(cacheKey, pending);
  pending.catch(() => perSession?.delete(cacheKey));
  return pending;
}

/**
 * 费用是否应记账。正数总是记账；为 0 时仅当本次用量中每个有 token 的计费桶都被命中的
 * 动态定价规则置为 0（免费分时窗口的 0 倍率 / 零价档位）时记账，以便落库 "0" 并覆盖会话中
 * 上一次的费用。其余零费用（例如规则只把未使用的桶置 0）视为价格缺失，不记账。
 */
export function isBillableCost(
  cost: Decimal,
  dynamicPricing: DynamicPricing | null | undefined,
  usage: UsageForPricing | null | undefined
): boolean {
  if (cost.gt(0)) return true;
  if (!cost.eq(0) || !dynamicPricing || !usage) return false;

  // calculateRequestCost 记录了实际使用的单价：每个有用量的计费项都为 0（显式 0 价或分时 0 倍率），
  // 且至少一项由动态定价置 0 时才是“算出来的 0”
  const evidence = getZeroCostEvidence(cost);
  if (evidence) return evidence.intentional;

  const window = dynamicPricing.timeBasedPricing;
  const tier = dynamicPricing.longContextPricing;
  const isZero = (multiplier: number | undefined, unitCost: number | undefined) =>
    (window != null && multiplier === 0) || (tier != null && unitCost === 0);

  const { cache5mTokens, cache1hTokens } = splitCacheCreationTokens(usage);

  const buckets: Array<{ tokens: number; zero: boolean }> = [
    // 按次请求费计入输入桶，只受分时输入倍率影响
    {
      tokens: dynamicPricing.requestFeeApplied ? 1 : 0,
      zero: window != null && window.inputMultiplier === 0,
    },
    {
      tokens: (usage.input_tokens ?? 0) + (usage.input_image_tokens ?? 0),
      zero: isZero(window?.inputMultiplier, tier?.inputCostPerToken),
    },
    {
      tokens: (usage.output_tokens ?? 0) + (usage.output_image_tokens ?? 0),
      zero: isZero(window?.outputMultiplier, tier?.outputCostPerToken),
    },
    {
      tokens: cache5mTokens ?? 0,
      zero: isZero(window?.cacheCreationMultiplier, tier?.cacheCreationInputTokenCost),
    },
    {
      tokens: cache1hTokens ?? 0,
      zero: isZero(window?.cacheCreationMultiplier, tier?.cacheCreationInputTokenCostAbove1hr),
    },
    {
      tokens: usage.cache_read_input_tokens ?? 0,
      zero: isZero(window?.cacheReadMultiplier, tier?.cacheReadInputTokenCost),
    },
  ];
  const used = buckets.filter((bucket) => bucket.tokens > 0);
  return used.length > 0 && used.every((bucket) => bucket.zero);
}
