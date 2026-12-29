import type { ModelPriceData, TimeBasedPricingWindow } from "@/types/model-price";

/** 命中的分时定价窗口，倍率已按分类回退并校验 */
export interface ResolvedTimeBasedPricing {
  index: number;
  label: string | null;
  timezone: string;
  start: string;
  end: string;
  inputMultiplier: number;
  outputMultiplier: number;
  cacheCreationMultiplier: number;
  cacheReadMultiplier: number;
}

const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEFAULT_TIMEZONE = "UTC";
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

/** 阶梯阈值上限（1 亿 token），超过视为脏数据 */
export const MAX_LONG_CONTEXT_THRESHOLD_TOKENS = 100_000_000;

const FORMATTER_CACHE_LIMIT = 512;
// 只缓存合法时区，避免外部输入的非法时区名无限占用内存
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** "HH:MM" -> 当天分钟数；非法返回 null */
export function parseClockMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = CLOCK_PATTERN.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function getFormatter(timezone: string): Intl.DateTimeFormat | null {
  const name = timezone.trim();
  if (!name) return null;
  const cached = formatterCache.get(name);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: name,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return null;
  }
  if (formatterCache.size >= FORMATTER_CACHE_LIMIT) formatterCache.clear();
  formatterCache.set(name, formatter);
  return formatter;
}

export function isValidTimezone(timezone: unknown): timezone is string {
  return typeof timezone === "string" && getFormatter(timezone) !== null;
}

/** 窗口时区：未配置为 UTC；配置了但不是字符串时返回 null（窗口不生效） */
function resolveWindowTimezone(value: unknown): string | null {
  if (value === undefined || value === null) return DEFAULT_TIMEZONE;
  if (typeof value !== "string") return null;
  return value.trim() || DEFAULT_TIMEZONE;
}

/** 给定时刻在某时区的 ISO 星期与当天分钟数 */
export function getZonedDayAndMinutes(
  at: Date,
  timezone: string
): { isoDay: number; minutes: number } | null {
  const formatter = getFormatter(timezone);
  if (!formatter || Number.isNaN(at.getTime())) return null;
  let weekday = "";
  let hour = Number.NaN;
  let minute = Number.NaN;
  for (const part of formatter.formatToParts(at)) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  const isoDay = WEEKDAY_TO_ISO[weekday];
  if (!isoDay || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { isoDay, minutes: (hour % 24) * 60 + minute };
}

function normalizeDays(days: unknown): number[] | null {
  if (days === undefined || days === null) return ALL_DAYS;
  if (!Array.isArray(days)) return null;
  const normalized = new Set<number>();
  for (const day of days) {
    if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) return null;
    normalized.add(day);
  }
  return normalized.size > 0 ? [...normalized].sort((a, b) => a - b) : null;
}

// 生效区间必须是带时区偏移的 ISO 8601 时刻，避免按服务器本地时区解释
const INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function parseOptionalInstant(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const text = value.trim();
  const match = INSTANT_PATTERN.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

/** 生效区间是否合法：单独的端点可解析，且同时给出时 from < until */
export function isValidEffectiveInstant(value: unknown): boolean {
  return parseOptionalInstant(value) !== null;
}

function previousIsoDay(isoDay: number): number {
  return isoDay === 1 ? 7 : isoDay - 1;
}

/**
 * 判断时刻是否落在窗口内。跨零点窗口的零点后部分归属窗口开始那一天，
 * 所以要用前一天去匹配 `days`。
 */
export function isTimeBasedPricingWindowActive(window: TimeBasedPricingWindow, at: Date): boolean {
  const start = parseClockMinutes(window.start);
  const end = parseClockMinutes(window.end);
  const days = normalizeDays(window.days);
  const timezone = resolveWindowTimezone(window.timezone);
  if (start === null || end === null || !days || !timezone) return false;

  const from = parseOptionalInstant(window.effective_from);
  const until = parseOptionalInstant(window.effective_until);
  if (from === null || until === null) return false;
  if (from !== undefined && until !== undefined && from >= until) return false;
  const atMs = at.getTime();
  if (from !== undefined && atMs < from) return false;
  if (until !== undefined && atMs >= until) return false;

  const zoned = getZonedDayAndMinutes(at, timezone);
  if (!zoned) return false;
  const { isoDay, minutes } = zoned;

  if (start === end) return days.includes(isoDay);
  if (start < end) return minutes >= start && minutes < end && days.includes(isoDay);
  if (minutes >= start) return days.includes(isoDay);
  if (minutes < end) return days.includes(previousIsoDay(isoDay));
  return false;
}

function resolveMultiplier(specific: unknown, fallback: number): number {
  return isNonNegativeFinite(specific) ? specific : fallback;
}

function hasAnyMultiplier(window: TimeBasedPricingWindow): boolean {
  return [
    window.multiplier,
    window.input_multiplier,
    window.output_multiplier,
    window.cache_creation_input_multiplier,
    window.cache_read_input_multiplier,
  ].some(isNonNegativeFinite);
}

/** 按完成时间匹配第一个生效的分时窗口 */
export function matchTimeBasedPricing(
  priceData: ModelPriceData,
  at: Date
): ResolvedTimeBasedPricing | null {
  const windows = priceData.time_based_pricing;
  if (!Array.isArray(windows)) return null;

  for (const [index, window] of windows.entries()) {
    if (!window || typeof window !== "object" || Array.isArray(window)) continue;
    if (!hasAnyMultiplier(window) || !isTimeBasedPricingWindowActive(window, at)) continue;

    const base = resolveMultiplier(window.multiplier, 1);
    return {
      index,
      label: typeof window.label === "string" && window.label.trim() ? window.label.trim() : null,
      timezone: resolveWindowTimezone(window.timezone) ?? DEFAULT_TIMEZONE,
      start: window.start.trim(),
      end: window.end.trim(),
      inputMultiplier: resolveMultiplier(window.input_multiplier, base),
      outputMultiplier: resolveMultiplier(window.output_multiplier, base),
      cacheCreationMultiplier: resolveMultiplier(window.cache_creation_input_multiplier, base),
      cacheReadMultiplier: resolveMultiplier(window.cache_read_input_multiplier, base),
    };
  }

  return null;
}

export type DynamicPricingValidationError =
  | { code: "not_array"; field: string }
  | { code: "invalid_entry"; field: string; index: number; reason: string };

const MULTIPLIER_KEYS = [
  "multiplier",
  "input_multiplier",
  "output_multiplier",
  "cache_creation_input_multiplier",
  "cache_read_input_multiplier",
] as const;

/** 校验 time_based_pricing（保存手动价格时使用） */
export function validateTimeBasedPricing(value: unknown): DynamicPricingValidationError | null {
  const field = "time_based_pricing";
  if (value === undefined) return null;
  if (!Array.isArray(value)) return { code: "not_array", field };

  for (const [index, entry] of value.entries()) {
    const fail = (reason: string): DynamicPricingValidationError => ({
      code: "invalid_entry",
      field,
      index,
      reason,
    });
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail("not_object");
    const window = entry as Record<string, unknown>;
    if (parseClockMinutes(window.start) === null) return fail("start");
    if (parseClockMinutes(window.end) === null) return fail("end");
    if (window.label !== undefined && typeof window.label !== "string") return fail("label");
    if (window.timezone !== undefined && !isValidTimezone(window.timezone)) return fail("timezone");
    if (window.days !== undefined && !normalizeDays(window.days)) return fail("days");
    const from = parseOptionalInstant(window.effective_from);
    const until = parseOptionalInstant(window.effective_until);
    if (from === null) return fail("effective_from");
    if (until === null) return fail("effective_until");
    if (from !== undefined && until !== undefined && from >= until) return fail("effective_range");
    for (const key of MULTIPLIER_KEYS) {
      if (window[key] !== undefined && !isNonNegativeFinite(window[key])) return fail(key);
    }
    if (!MULTIPLIER_KEYS.some((key) => isNonNegativeFinite(window[key]))) {
      return fail("multiplier");
    }
  }

  return null;
}

const TIER_PRICE_KEYS = [
  "input_multiplier",
  "output_multiplier",
  "cache_creation_input_multiplier",
  "cache_creation_input_multiplier_above_1hr",
  "cache_read_input_multiplier",
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "cache_read_input_token_cost",
  "input_cost_per_token_priority",
  "output_cost_per_token_priority",
  "cache_read_input_token_cost_priority",
  "input_cost_per_image_token",
  "output_cost_per_image_token",
] as const;

const TIER_COST_BASE_KEYS: Record<string, readonly string[]> = {
  // 图片 token 档位价同样由输入 / 输出倍率推导，仅有图片 token 基础价的模型也可用倍率
  input_multiplier: [
    "input_cost_per_token",
    "input_cost_per_image_token",
    "input_cost_per_token_priority",
  ],
  output_multiplier: [
    "output_cost_per_token",
    "output_cost_per_image_token",
    "output_cost_per_token_priority",
  ],
  cache_creation_input_multiplier: ["cache_creation_input_token_cost", "input_cost_per_token"],
  cache_creation_input_multiplier_above_1hr: [
    "cache_creation_input_token_cost_above_1hr",
    "cache_creation_input_token_cost",
    "input_cost_per_token",
  ],
  cache_read_input_multiplier: [
    "cache_read_input_token_cost",
    "input_cost_per_token",
    "output_cost_per_token",
    "cache_read_input_token_cost_priority",
  ],
};

const TIER_EXPLICIT_COST_KEYS = [
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "cache_read_input_token_cost",
  "input_cost_per_token_priority",
  "output_cost_per_token_priority",
  "cache_read_input_token_cost_priority",
  "input_cost_per_image_token",
  "output_cost_per_image_token",
] as const;

const MULTIPLIER_EXPLICIT_COST_KEY: Record<string, string> = {
  input_multiplier: "input_cost_per_token",
  output_multiplier: "output_cost_per_token",
  cache_creation_input_multiplier: "cache_creation_input_token_cost",
  cache_creation_input_multiplier_above_1hr: "cache_creation_input_token_cost_above_1hr",
  cache_read_input_multiplier: "cache_read_input_token_cost",
};

/**
 * 档位能否解析出实际单价：至少有一个分类可解析，且每个配置了倍率的分类都能解析
 * （同分类有显式价，或倍率对应的基础价存在）。返回失败的倍率字段名，或 "unresolvable"。
 */
function findUnresolvableTierField(
  tier: Record<string, unknown>,
  base: Record<string, unknown>
): string | null {
  let anyResolvable = TIER_EXPLICIT_COST_KEYS.some((key) => isNonNegativeFinite(tier[key]));
  for (const [multiplierKey, baseKeys] of Object.entries(TIER_COST_BASE_KEYS)) {
    if (!isNonNegativeFinite(tier[multiplierKey])) continue;
    const explicitKey = MULTIPLIER_EXPLICIT_COST_KEY[multiplierKey];
    const resolvable =
      isNonNegativeFinite(tier[explicitKey]) ||
      baseKeys.some((key) => isNonNegativeFinite(base[key]));
    if (!resolvable) return multiplierKey;
    anyResolvable = true;
  }
  return anyResolvable ? null : "unresolvable";
}

function validateTierEntry(entry: unknown, base: Record<string, unknown> | null): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "not_object";
  const tier = entry as Record<string, unknown>;
  const threshold = tier.threshold_tokens;
  if (
    typeof threshold !== "number" ||
    !Number.isSafeInteger(threshold) ||
    threshold <= 0 ||
    threshold > MAX_LONG_CONTEXT_THRESHOLD_TOKENS
  ) {
    return "threshold_tokens";
  }
  if (tier.scope !== undefined && tier.scope !== "request" && tier.scope !== "session") {
    return "scope";
  }
  for (const key of TIER_PRICE_KEYS) {
    if (tier[key] !== undefined && !isNonNegativeFinite(tier[key])) return key;
  }
  if (!TIER_PRICE_KEYS.some((key) => isNonNegativeFinite(tier[key]))) return "price";
  if (base) {
    // 失败分类统一报 "unresolvable"；具体字段由调用方从配置中定位
    if (findUnresolvableTierField(tier, base)) return "unresolvable";
  }
  return null;
}

/**
 * 校验 long_context_pricing_tiers。传入 priceData 时额外检查与 long_context_pricing
 * 的阈值冲突，以及仅倍率档位是否有对应基础价。
 */
export function validateLongContextPricingTiers(
  value: unknown,
  priceData?: Record<string, unknown>
): DynamicPricingValidationError | null {
  const field = "long_context_pricing_tiers";
  if (value === undefined) return null;
  if (!Array.isArray(value)) return { code: "not_array", field };

  const seenThresholds = new Set<number>();
  const legacy = priceData?.long_context_pricing as Record<string, unknown> | undefined;
  if (legacy && typeof legacy === "object" && typeof legacy.threshold_tokens === "number") {
    seenThresholds.add(legacy.threshold_tokens);
  }
  for (const [index, entry] of value.entries()) {
    const reason = validateTierEntry(entry, priceData ?? null);
    if (reason) return { code: "invalid_entry", field, index, reason };
    const threshold = (entry as LongContextPricingLike).threshold_tokens;
    if (seenThresholds.has(threshold)) {
      return { code: "invalid_entry", field, index, reason: "duplicate_threshold" };
    }
    seenThresholds.add(threshold);
  }

  return null;
}

type LongContextPricingLike = { threshold_tokens: number };

const DYNAMIC_PRICING_FIELDS = [
  "long_context_pricing",
  "long_context_pricing_tiers",
  "time_based_pricing",
] as const;

// 计费器在未越过任何阈值时使用的普通价格（不含 200K/272K 平铺价、阶梯价与 provider 节点）
const ORDINARY_BASE_PRICE_KEYS = [
  "input_cost_per_token",
  "output_cost_per_token",
  "input_cost_per_request",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "cache_read_input_token_cost",
  "input_cost_per_token_priority",
  "output_cost_per_token_priority",
  "cache_read_input_token_cost_priority",
  // 按张计价的 input/output_cost_per_image 不是可计费项（计费器没有按张的计费桶），不能作为分时基础价
  "output_cost_per_image_token",
  "input_cost_per_image_token",
] as const;

/**
 * 分时倍率作用于每次请求：未越过任何阶梯时也必须有可计费的普通价格。
 * 手动价格在运行时直接使用顶层数据，不选择 provider 节点。
 */
function hasOrdinaryBasePrice(priceData: Record<string, unknown>): boolean {
  return ORDINARY_BASE_PRICE_KEYS.some((key) => {
    const value = priceData[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  });
}

function validateTopLevelDynamicPricing(
  priceData: Record<string, unknown>
): DynamicPricingValidationError | null {
  const legacy = priceData.long_context_pricing;
  if (legacy !== undefined && legacy !== null) {
    const reason = validateTierEntry(legacy, priceData);
    if (reason) return { code: "invalid_entry", field: "long_context_pricing", index: 0, reason };
  }
  const error =
    validateLongContextPricingTiers(priceData.long_context_pricing_tiers, priceData) ??
    validateTimeBasedPricing(priceData.time_based_pricing);
  if (error) return error;
  // 分时窗口只是倍率：模型本身必须有可计费的普通价格，否则保存后运行时会被当作“无价格”或计 0
  const windows = priceData.time_based_pricing;
  if (Array.isArray(windows) && windows.length > 0 && !hasOrdinaryBasePrice(priceData)) {
    return {
      code: "invalid_entry",
      field: "time_based_pricing",
      index: 0,
      reason: "no_base_price",
    };
  }
  return null;
}

/** 校验一份价格数据中的全部动态定价字段（手动保存与批量导入共用），含各 provider 节点 */
export function validateDynamicPricing(
  priceData: Record<string, unknown>
): DynamicPricingValidationError | null {
  const error = validateTopLevelDynamicPricing(priceData);
  if (error) return error;

  // 手动价格解析不会选择 provider 节点，节点内的阶梯 / 分时规则永远不会生效：直接拒绝，
  // 避免管理员以为规则已配置
  const pricing = priceData.pricing;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) return null;
  for (const [providerKey, node] of Object.entries(pricing as Record<string, unknown>)) {
    if (!node || typeof node !== "object" || Array.isArray(node)) continue;
    const nodeRecord = node as Record<string, unknown>;
    const field = DYNAMIC_PRICING_FIELDS.find(
      (key) => nodeRecord[key] !== undefined && nodeRecord[key] !== null
    );
    if (field) {
      return {
        code: "invalid_entry",
        field: `pricing.${providerKey}.${field}`,
        index: 0,
        reason: "provider_scope_unsupported",
      };
    }
  }
  return null;
}
