import DecimalBase from "decimal.js-light";
import type {
  LongContextPricing,
  ModelPriceData,
  TimeBasedPricingWindow,
} from "@/types/model-price";
import { isValidEffectiveInstant, parseClockMinutes } from "./dynamic-pricing";

// 本地 Decimal 实例，避免依赖服务端 currency 模块（含 logger）
const Decimal = DecimalBase.clone({ precision: 30 });

/**
 * 价格编辑抽屉中阶梯 / 分时编辑器的表单模型。
 *
 * 表单只编辑常用字段；行上原有的其他字段（例如阶梯倍率、生效区间）保存在 `raw` 中，
 * 保存时原样带回，不会因为界面未展示而丢失。
 */

const MILLION = 1_000_000;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

export type TierPriceField = "input" | "output" | "cacheRead" | "cacheWrite5m" | "cacheWrite1h";

export const TIER_PRICE_FIELDS: readonly TierPriceField[] = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
];

const TIER_PRICE_KEY: Record<TierPriceField, keyof LongContextPricing> = {
  input: "input_cost_per_token",
  output: "output_cost_per_token",
  cacheRead: "cache_read_input_token_cost",
  cacheWrite5m: "cache_creation_input_token_cost",
  cacheWrite1h: "cache_creation_input_token_cost_above_1hr",
};

const TIER_MULTIPLIER_KEY: Record<TierPriceField, keyof LongContextPricing> = {
  input: "input_multiplier",
  output: "output_multiplier",
  cacheRead: "cache_read_input_multiplier",
  cacheWrite5m: "cache_creation_input_multiplier",
  cacheWrite1h: "cache_creation_input_multiplier_above_1hr",
};

/** priority 服务等级的档位价（可选，折叠在每个阶梯行的 priority 分组中） */
export type TierPriorityField = "input" | "output" | "cacheRead";

export const TIER_PRIORITY_FIELDS: readonly TierPriorityField[] = ["input", "output", "cacheRead"];

const TIER_PRIORITY_KEY: Record<TierPriorityField, keyof LongContextPricing> = {
  input: "input_cost_per_token_priority",
  output: "output_cost_per_token_priority",
  cacheRead: "cache_read_input_token_cost_priority",
};

/** 图片 token 的档位价（可选）；留空时按档位输入 / 输出倍率作用在模型的图片 token 基础价上 */
export type TierImageField = "input" | "output";

export const TIER_IMAGE_FIELDS: readonly TierImageField[] = ["input", "output"];

const TIER_IMAGE_KEY: Record<TierImageField, keyof LongContextPricing> = {
  input: "input_cost_per_image_token",
  output: "output_cost_per_image_token",
};

export type WindowMultiplierField = "input" | "output" | "cacheCreation" | "cacheRead";

export const WINDOW_MULTIPLIER_FIELDS: readonly WindowMultiplierField[] = [
  "input",
  "output",
  "cacheCreation",
  "cacheRead",
];

const WINDOW_MULTIPLIER_KEY: Record<WindowMultiplierField, keyof TimeBasedPricingWindow> = {
  input: "input_multiplier",
  output: "output_multiplier",
  cacheCreation: "cache_creation_input_multiplier",
  cacheRead: "cache_read_input_multiplier",
};

export interface TierFormRow {
  id: string;
  thresholdTokens: string;
  scope: "request" | "session";
  /** 每百万 token 的美元价格；空串表示沿用基础价（或 raw 中的倍率） */
  prices: Record<TierPriceField, string>;
  /** priority 服务等级的档位价（每百万 token）；空串表示沿用倍率或模型的 priority 基础价 */
  priorityPrices: Record<TierPriorityField, string>;
  /** 图片 token 的档位价（每百万 token）；空串表示沿用倍率 x 模型的图片 token 基础价 */
  imagePrices: Record<TierImageField, string>;
  /**
   * 浏览器判定为无法解析的数字输入（validity.badInput，例如 "1e"）。此时 input.value 为空串，
   * 若不记录会被当作“清空”而静默丢掉原有价格。键为 "threshold"、"price.<field>"、
   * "priority.<field>"、"image.<field>"
   */
  badInput?: string[];
  raw: Record<string, unknown>;
}

export interface WindowFormRow {
  id: string;
  label: string;
  timezone: string;
  start: string;
  end: string;
  days: number[];
  multiplier: string;
  multipliers: Record<WindowMultiplierField, string>;
  /** 生效区间（带时区偏移的 ISO 8601 时刻）；空串表示不限 */
  effectiveFrom: string;
  effectiveUntil: string;
  /** 无法解析的数字输入，键为 "multiplier" 或 "multipliers.<field>"，见 TierFormRow.badInput */
  badInput?: string[];
  raw: Record<string, unknown>;
}

/** 按某个输入框当前的 validity.badInput 更新行上的 badInput 列表 */
export function updateBadInput(
  current: string[] | undefined,
  key: string,
  bad: boolean
): string[] | undefined {
  const next = new Set(current ?? []);
  if (bad) next.add(key);
  else next.delete(key);
  return next.size > 0 ? [...next].sort() : undefined;
}

export type DynamicPricingFormError =
  | { kind: "tier"; index: number; field: "thresholdTokens" | "duplicate" | "price" | "empty" }
  | {
      kind: "window";
      index: number;
      field:
        | "start"
        | "end"
        | "timezone"
        | "days"
        | "multiplier"
        | "empty"
        | "effectiveFrom"
        | "effectiveUntil"
        | "effectiveRange";
    };

let rowCounter = 0;
function nextRowId(prefix: string): string {
  rowCounter += 1;
  return `${prefix}-${rowCounter}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function perTokenToPerMillion(value: unknown): string {
  if (!isNonNegativeNumber(value)) return "";
  return Number(new Decimal(value).mul(MILLION).toPrecision(12)).toString();
}

function perMillionToPerToken(value: number): number {
  return new Decimal(value).div(MILLION).toNumber();
}

function numberToString(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toString() : "";
}

/** 空串 -> undefined；非法 -> null */
function parseNonNegative(value: string): number | undefined | null {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** 200000 -> 200K，1000000 -> 1M */
export function formatTokenCount(value: string): string | null {
  const parsed = Number(value.trim());
  if (!value.trim() || !Number.isInteger(parsed) || parsed <= 0) return null;
  if (parsed >= 1_000_000 && parsed % 100_000 === 0) return `${parsed / 1_000_000}M`;
  if (parsed >= 1_000 && parsed % 100 === 0) return `${parsed / 1_000}K`;
  return parsed.toLocaleString("en-US");
}

export function createEmptyTierRow(): TierFormRow {
  return {
    id: nextRowId("tier"),
    thresholdTokens: "",
    scope: "request",
    prices: { input: "", output: "", cacheRead: "", cacheWrite5m: "", cacheWrite1h: "" },
    priorityPrices: { input: "", output: "", cacheRead: "" },
    imagePrices: { input: "", output: "" },
    raw: {},
  };
}

export function createEmptyWindowRow(): WindowFormRow {
  return {
    id: nextRowId("window"),
    label: "",
    timezone: "Asia/Shanghai",
    start: "00:00",
    end: "08:00",
    days: [1, 2, 3, 4, 5, 6, 7],
    multiplier: "",
    multipliers: { input: "", output: "", cacheCreation: "", cacheRead: "" },
    effectiveFrom: "",
    effectiveUntil: "",
    raw: {},
  };
}

function tierRowFromValue(value: Record<string, unknown>): TierFormRow {
  const row = createEmptyTierRow();
  row.thresholdTokens = numberToString(value.threshold_tokens);
  row.scope = value.scope === "session" ? "session" : "request";
  for (const field of TIER_PRICE_FIELDS) {
    row.prices[field] = perTokenToPerMillion(value[TIER_PRICE_KEY[field]]);
  }
  for (const field of TIER_PRIORITY_FIELDS) {
    row.priorityPrices[field] = perTokenToPerMillion(value[TIER_PRIORITY_KEY[field]]);
  }
  for (const field of TIER_IMAGE_FIELDS) {
    row.imagePrices[field] = perTokenToPerMillion(value[TIER_IMAGE_KEY[field]]);
  }
  row.raw = { ...value };
  return row;
}

/**
 * 从价格数据读取阶梯行：旧的单档 long_context_pricing 排在最前。
 * 阈值重复时与计费逻辑一致，保留先出现的（long_context_pricing 优先）。
 */
export function tierRowsFromPriceData(priceData: ModelPriceData): TierFormRow[] {
  const values: Record<string, unknown>[] = [];
  if (isPlainObject(priceData.long_context_pricing)) {
    values.push(priceData.long_context_pricing as Record<string, unknown>);
  }
  if (Array.isArray(priceData.long_context_pricing_tiers)) {
    for (const tier of priceData.long_context_pricing_tiers) {
      if (isPlainObject(tier)) values.push(tier);
    }
  }
  const seen = new Set<unknown>();
  const unique = values.filter((value) => {
    const threshold = value.threshold_tokens;
    if (typeof threshold !== "number") return true;
    if (seen.has(threshold)) return false;
    seen.add(threshold);
    return true;
  });
  return unique.map(tierRowFromValue);
}

export function windowRowsFromPriceData(priceData: ModelPriceData): WindowFormRow[] {
  if (!Array.isArray(priceData.time_based_pricing)) return [];
  return priceData.time_based_pricing.filter(isPlainObject).map((value) => {
    const row = createEmptyWindowRow();
    const window = value as unknown as Record<string, unknown>;
    row.label = typeof window.label === "string" ? window.label : "";
    row.timezone = typeof window.timezone === "string" ? window.timezone : "UTC";
    row.start = typeof window.start === "string" ? window.start : "";
    row.end = typeof window.end === "string" ? window.end : "";
    row.days = Array.isArray(window.days)
      ? window.days.filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7)
      : [...ALL_DAYS];
    row.multiplier = numberToString(window.multiplier);
    for (const field of WINDOW_MULTIPLIER_FIELDS) {
      row.multipliers[field] = numberToString(window[WINDOW_MULTIPLIER_KEY[field]]);
    }
    row.effectiveFrom = typeof window.effective_from === "string" ? window.effective_from : "";
    row.effectiveUntil = typeof window.effective_until === "string" ? window.effective_until : "";
    row.raw = { ...window };
    return row;
  });
}

/** 价格框是否仍是载入时的值（按与载入相同的格式比较） */
function isLoadedPriceUnchanged(row: TierFormRow, key: string, text: string): boolean {
  const original = row.raw[key];
  return isNonNegativeNumber(original) && perTokenToPerMillion(original) === text.trim();
}

/** raw 中带倍率的价格字段，供界面展示并允许清除 */
/**
 * 保存后仍然有效的倍率：与 buildTiersFromRows 一致，某字段填写了与载入值不同的显式价格时，
 * 该字段原有的倍率会在序列化时被去掉，此处返回 null。
 */
function getEffectiveTierMultiplier(row: TierFormRow, field: TierPriceField): number | null {
  const text = row.prices[field];
  const typed = parseNonNegative(text);
  if (typeof typed === "number" && !isLoadedPriceUnchanged(row, TIER_PRICE_KEY[field], text)) {
    return null;
  }
  return getTierRawMultiplier(row, field);
}

/** 保存后仍会生效的 raw 倍率（已被改动的显式价格取代的不再列出），供界面展示并允许清除 */
export function getTierRawMultipliers(
  row: TierFormRow
): Array<{ field: TierPriceField; value: number }> {
  return TIER_PRICE_FIELDS.flatMap((field) => {
    const value = getEffectiveTierMultiplier(row, field);
    return value === null ? [] : [{ field, value }];
  });
}

/** 去掉阶梯行 raw 中某个价格字段的倍率（返回新行） */
export function clearTierRawMultiplier(row: TierFormRow, field: TierPriceField): TierFormRow {
  const raw = { ...row.raw };
  delete raw[TIER_MULTIPLIER_KEY[field]];
  return { ...row, raw };
}

/** 阶梯行上 raw 中已有的倍率，用作空价格输入框的占位提示 */
export function getTierRawMultiplier(row: TierFormRow, field: TierPriceField): number | null {
  const value = row.raw[TIER_MULTIPLIER_KEY[field]];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseNumberOrNull(value: string): number | null {
  const parsed = parseNonNegative(value);
  return typeof parsed === "number" ? parsed : null;
}

/**
 * 价格框留空时实际生效的单价（每百万 token），与计费逻辑一致：
 * - 本字段有 raw 倍率时：基础价 x 倍率；
 * - 缓存字段没有自身倍率时沿用输入倍率（raw 中的 input_multiplier，或填写的输入价 / 基础输入价）；
 * - 否则沿用基础价（缓存基础价缺失时按输入价的默认比例推算）。
 * 返回 null 表示无法推算。
 */
/** 与某个结构化档位同阈值的旧版平铺长上下文价（每 token） */
export interface FlatTierSupplement {
  input?: number;
  output?: number;
  cacheCreation?: number;
  cacheCreation1h?: number;
  cacheRead?: number;
}

const OPENAI_FLAT_THRESHOLD = 272_000;
const DEFAULT_FLAT_THRESHOLD = 200_000;

function flatNumber(priceData: Record<string, unknown>, key: string): number | undefined {
  const value = priceData[key];
  return isNonNegativeNumber(value) ? value : undefined;
}

/** 模型是否有真实的缓存基础价（决定缓存类平铺价能否生效） */
export interface FlatCacheBases {
  cacheCreation: boolean;
  cacheCreation1h: boolean;
  cacheRead: boolean;
}

function cacheBasesFromPriceData(priceData: Record<string, unknown>): FlatCacheBases {
  const cacheCreation = priceData.cache_creation_input_token_cost != null;
  return {
    cacheCreation,
    cacheCreation1h: cacheCreation || priceData.cache_creation_input_token_cost_above_1hr != null,
    cacheRead: priceData.cache_read_input_token_cost != null,
  };
}

/**
 * 与计费 hasFlatFields 一致（普通请求）：只认支持的计费字段，且缓存类平铺价需要对应的真实缓存基础价
 * （5m 需要 5m 基础价；1h 需要 1h 或 5m 基础价；读取需要读取基础价）。
 */
function hasFlatFieldsFor(
  priceData: Record<string, unknown>,
  suffix: "200k" | "272k",
  bases: FlatCacheBases
): boolean {
  const usable = (key: string) => isNonNegativeNumber(priceData[`${key}_above_${suffix}_tokens`]);
  return (
    usable("input_cost_per_token") ||
    usable("output_cost_per_token") ||
    (bases.cacheCreation && usable("cache_creation_input_token_cost")) ||
    (bases.cacheCreation1h &&
      (usable("cache_creation_input_token_cost_above_1hr") ||
        usable("cache_creation_input_token_cost"))) ||
    (bases.cacheRead && usable("cache_read_input_token_cost"))
  );
}

/**
 * 档位阈值处可补足档位未指定分类的平铺价（*_above_200k_tokens / *_above_272k_tokens）。
 * 与计费 computeCostBuckets / resolveFlatLongContextRates 一致（普通请求，不含 priority）：
 * 按“已越过该档位阈值”取平铺档，只有平铺阈值与档位阈值相同才补充；gpt / gpt-pro 只有 200K
 * 字段时平铺阈值为 272000。缓存平铺价是否适用还取决于真实的缓存基础价，由调用方判断。
 */
export function resolveFlatTierSupplement(
  priceData: Record<string, unknown> | null | undefined,
  thresholdTokens: number,
  cacheBases?: FlatCacheBases
): FlatTierSupplement | null {
  if (!priceData || !Number.isInteger(thresholdTokens) || thresholdTokens <= 0) return null;
  const bases = cacheBases ?? cacheBasesFromPriceData(priceData);
  const has272k = hasFlatFieldsFor(priceData, "272k", bases);
  const has200k = hasFlatFieldsFor(priceData, "200k", bases);
  if (!has272k && !has200k) return null;

  const family = typeof priceData.model_family === "string" ? priceData.model_family : "";
  const isGptFamily = family === "gpt" || family === "gpt-pro";
  const threshold200k = isGptFamily && !has272k ? OPENAI_FLAT_THRESHOLD : DEFAULT_FLAT_THRESHOLD;
  const trigger = thresholdTokens + 1;

  let use272k = false;
  if (has272k && trigger > OPENAI_FLAT_THRESHOLD) use272k = true;
  else if (!(has200k && trigger > threshold200k)) return null;
  const flatThreshold = use272k ? OPENAI_FLAT_THRESHOLD : threshold200k;
  if (flatThreshold !== thresholdTokens) return null;

  const pick = (category: string) =>
    (use272k ? flatNumber(priceData, `${category}_above_272k_tokens`) : undefined) ??
    flatNumber(priceData, `${category}_above_200k_tokens`);
  const cacheCreation = pick("cache_creation_input_token_cost");
  const cacheCreation1h =
    (use272k
      ? (flatNumber(priceData, "cache_creation_input_token_cost_above_1hr_above_272k_tokens") ??
        flatNumber(priceData, "cache_creation_input_token_cost_above_1hr_above_200k_tokens"))
      : flatNumber(priceData, "cache_creation_input_token_cost_above_1hr_above_200k_tokens")) ??
    cacheCreation;
  return {
    input: pick("input_cost_per_token"),
    output: pick("output_cost_per_token"),
    cacheCreation,
    cacheCreation1h,
    cacheRead: pick("cache_read_input_token_cost"),
  };
}

export function getTierInheritedPrice(
  row: TierFormRow,
  field: TierPriceField,
  basePrices: Record<TierPriceField, string>,
  flat: FlatTierSupplement | null = null
): { value: string; multiplier: number | null; flat?: true } | null {
  const baseInput = parseNumberOrNull(basePrices.input);
  const baseOutput = parseNumberOrNull(basePrices.output);
  const base5m =
    parseNumberOrNull(basePrices.cacheWrite5m) ?? (baseInput !== null ? baseInput * 1.25 : null);
  const baseByField: Record<TierPriceField, number | null> = {
    input: baseInput,
    output: baseOutput,
    cacheRead:
      parseNumberOrNull(basePrices.cacheRead) ??
      (baseInput !== null ? baseInput * 0.1 : baseOutput !== null ? baseOutput * 0.1 : null),
    cacheWrite5m: base5m,
    cacheWrite1h:
      parseNumberOrNull(basePrices.cacheWrite1h) ?? (baseInput !== null ? baseInput * 2 : base5m),
  };

  // 按序列化后的有效行计算，并与 resolveLongContextPricingEntry 的回退链一致：
  //   input  = input_multiplier ?? 显式输入价 / 基础输入价
  //   5m     = cache_creation_input_multiplier ?? input
  //   1h     = cache_creation_input_multiplier_above_1hr ?? 5m
  //   read   = cache_read_input_multiplier ?? input
  //   output = output_multiplier（留空时没有可推导的显式价）
  // 显式的缓存价只作用于本字段，不会成为其他字段的倍率来源。
  const effective = (target: TierPriceField) => getEffectiveTierMultiplier(row, target);
  const typedInput = parseNumberOrNull(row.prices.input);
  const inputMultiplier =
    effective("input") ??
    (typedInput !== null && baseInput !== null && baseInput > 0 ? typedInput / baseInput : null);
  const cacheCreationMultiplier = effective("cacheWrite5m") ?? inputMultiplier;
  const multiplierByField: Record<TierPriceField, number | null> = {
    input: effective("input"),
    output: effective("output"),
    cacheWrite5m: cacheCreationMultiplier,
    cacheWrite1h: effective("cacheWrite1h") ?? cacheCreationMultiplier,
    cacheRead: effective("cacheRead") ?? inputMultiplier,
  };
  const multiplier = multiplierByField[field];

  // 档位本字段没有可解析的价格时，计费先用同阈值的平铺价补足，再回退到基础价。
  // 缓存平铺价只在真实缓存基础价存在时生效（与 computeCostBuckets 一致）。
  const baseLacking = multiplier === null || baseByField[field] === null;
  if (baseLacking && flat) {
    const flatByField: Record<TierPriceField, number | undefined> = {
      input: flat.input,
      output: flat.output,
      cacheWrite5m: basePrices.cacheWrite5m.trim() ? flat.cacheCreation : undefined,
      // 1h 平铺价需要 1h 或 5m 的真实缓存创建基础价；5m 平铺价只认 5m 基础价
      cacheWrite1h:
        basePrices.cacheWrite1h.trim() || basePrices.cacheWrite5m.trim()
          ? flat.cacheCreation1h
          : undefined,
      cacheRead: basePrices.cacheRead.trim() ? flat.cacheRead : undefined,
    };
    const flatValue = flatByField[field];
    if (flatValue !== undefined) {
      return { value: perTokenToPerMillion(flatValue), multiplier: null, flat: true };
    }
  }

  const base = baseByField[field];
  if (base === null) return null;
  const value = multiplier === null ? base : base * multiplier;
  return { value: Number(value.toPrecision(12)).toString(), multiplier };
}

export function buildTiersFromRows(
  rows: TierFormRow[]
): { ok: true; value: LongContextPricing[] } | { ok: false; error: DynamicPricingFormError } {
  const value: LongContextPricing[] = [];
  const seen = new Set<number>();

  for (const [index, row] of rows.entries()) {
    const threshold = Number(row.thresholdTokens.trim());
    const badInput = row.badInput ?? [];
    if (
      badInput.includes("threshold") ||
      !row.thresholdTokens.trim() ||
      !Number.isInteger(threshold) ||
      threshold <= 0
    ) {
      return { ok: false, error: { kind: "tier", index, field: "thresholdTokens" } };
    }
    if (seen.has(threshold)) {
      return { ok: false, error: { kind: "tier", index, field: "duplicate" } };
    }
    seen.add(threshold);
    if (badInput.some((key) => key !== "threshold")) {
      return { ok: false, error: { kind: "tier", index, field: "price" } };
    }

    const tier: Record<string, unknown> = { ...row.raw, threshold_tokens: threshold };
    if (row.scope === "session") tier.scope = "session";
    else delete tier.scope;

    for (const field of TIER_PRICE_FIELDS) {
      const parsed = parseNonNegative(row.prices[field]);
      if (parsed === null) {
        return { ok: false, error: { kind: "tier", index, field: "price" } };
      }
      const key = TIER_PRICE_KEY[field];
      if (parsed === undefined) {
        delete tier[key];
        continue;
      }
      if (isLoadedPriceUnchanged(row, key, row.prices[field])) {
        // 未改动的价格（连同原有倍率）原样保留，避免每次保存都按 12 位有效数字取整
        tier[key] = row.raw[key];
        continue;
      }
      // 改动后的显式价格取代该字段原有的倍率，避免旧倍率继续影响其他字段
      delete tier[TIER_MULTIPLIER_KEY[field]];
      tier[key] = perMillionToPerToken(parsed);
    }

    const optionalPrices: Array<[string, string]> = [
      ...TIER_PRIORITY_FIELDS.map((field): [string, string] => [
        TIER_PRIORITY_KEY[field],
        row.priorityPrices[field],
      ]),
      ...TIER_IMAGE_FIELDS.map((field): [string, string] => [
        TIER_IMAGE_KEY[field],
        row.imagePrices[field],
      ]),
    ];
    for (const [key, text] of optionalPrices) {
      const parsed = parseNonNegative(text);
      if (parsed === null) {
        return { ok: false, error: { kind: "tier", index, field: "price" } };
      }
      if (parsed === undefined) delete tier[key];
      else if (!isLoadedPriceUnchanged(row, key, text)) tier[key] = perMillionToPerToken(parsed);
      else tier[key] = row.raw[key];
    }

    const hasPrice = [
      ...Object.values(TIER_PRICE_KEY),
      ...Object.values(TIER_MULTIPLIER_KEY),
      ...Object.values(TIER_PRIORITY_KEY),
      ...Object.values(TIER_IMAGE_KEY),
    ].some((key) => typeof tier[key] === "number");
    if (!hasPrice) {
      return { ok: false, error: { kind: "tier", index, field: "empty" } };
    }
    value.push(tier as unknown as LongContextPricing);
  }

  return { ok: true, value };
}

export function buildWindowsFromRows(
  rows: WindowFormRow[],
  isValidTimezone: (timezone: string) => boolean
): { ok: true; value: TimeBasedPricingWindow[] } | { ok: false; error: DynamicPricingFormError } {
  const value: TimeBasedPricingWindow[] = [];

  for (const [index, row] of rows.entries()) {
    const fail = (
      field: Extract<DynamicPricingFormError, { kind: "window" }>["field"]
    ): { ok: false; error: DynamicPricingFormError } => ({
      ok: false,
      error: { kind: "window", index, field },
    });

    if (parseClockMinutes(row.start) === null) return fail("start");
    if (parseClockMinutes(row.end) === null) return fail("end");
    const timezone = row.timezone.trim() || "UTC";
    if (!isValidTimezone(timezone)) return fail("timezone");
    const days = [...new Set(row.days)]
      .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      .sort((a, b) => a - b);
    if (days.length === 0) return fail("days");

    const effectiveFrom = row.effectiveFrom.trim();
    const effectiveUntil = row.effectiveUntil.trim();
    if (effectiveFrom && !isValidEffectiveInstant(effectiveFrom)) return fail("effectiveFrom");
    if (effectiveUntil && !isValidEffectiveInstant(effectiveUntil)) return fail("effectiveUntil");
    if (
      effectiveFrom &&
      effectiveUntil &&
      Date.parse(effectiveFrom) >= Date.parse(effectiveUntil)
    ) {
      return fail("effectiveRange");
    }

    const window: Record<string, unknown> = {
      ...row.raw,
      timezone,
      start: row.start.trim(),
      end: row.end.trim(),
    };
    if (effectiveFrom) window.effective_from = effectiveFrom;
    else delete window.effective_from;
    if (effectiveUntil) window.effective_until = effectiveUntil;
    else delete window.effective_until;
    const label = row.label.trim();
    if (label) window.label = label;
    else delete window.label;
    if (days.length === 7) delete window.days;
    else window.days = days;

    if (row.badInput && row.badInput.length > 0) return fail("multiplier");
    const base = parseNonNegative(row.multiplier);
    if (base === null) return fail("multiplier");
    if (base === undefined) delete window.multiplier;
    else window.multiplier = base;

    for (const field of WINDOW_MULTIPLIER_FIELDS) {
      const parsed = parseNonNegative(row.multipliers[field]);
      if (parsed === null) return fail("multiplier");
      const key = WINDOW_MULTIPLIER_KEY[field];
      if (parsed === undefined) delete window[key];
      else window[key] = parsed;
    }

    const hasMultiplier = ["multiplier", ...Object.values(WINDOW_MULTIPLIER_KEY)].some(
      (key) => typeof window[key] === "number"
    );
    if (!hasMultiplier) return fail("empty");
    value.push(window as unknown as TimeBasedPricingWindow);
  }

  return { ok: true, value };
}

/**
 * 把编辑器结果合并进高级字段 JSON 对象。编辑器有行时以编辑器为准；
 * 编辑器为空时保留用户在 JSON 中手写的同名字段。
 * （抽屉回填时这些字段已从高级字段 JSON 中剔除，交由编辑器管理。）
 */
export function mergeDynamicPricingIntoExtra(
  extra: Record<string, unknown>,
  tiers: LongContextPricing[],
  windows: TimeBasedPricingWindow[]
): Record<string, unknown> {
  const merged = { ...extra };
  if (tiers.length > 0) {
    merged.long_context_pricing_tiers = tiers;
    // 旧的单档已作为编辑器第一行载入并写入 tiers，不能再单独保留
    delete merged.long_context_pricing;
  }
  if (windows.length > 0) merged.time_based_pricing = windows;
  return merged;
}

const TIER_JSON_FIELDS = ["long_context_pricing", "long_context_pricing_tiers"] as const;

/**
 * 高级字段 JSON 与结构化编辑器同时配置同一类动态定价时返回冲突类别，
 * 由界面提示用户，而不是静默覆盖其中一方。
 */
export function findDynamicPricingConflict(
  extra: Record<string, unknown>,
  hasTierRows: boolean,
  hasWindowRows: boolean
): "tiers" | "windows" | null {
  if (hasTierRows && TIER_JSON_FIELDS.some((key) => extra[key] !== undefined)) return "tiers";
  if (hasWindowRows && extra.time_based_pricing !== undefined) return "windows";
  return null;
}
