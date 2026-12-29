import { CONTEXT_1M_TOKEN_THRESHOLD } from "@/lib/special-attributes";
import type { LongContextPricing, ModelPriceData } from "@/types/model-price";
import { COST_SCALE, Decimal, toDecimal } from "./currency";
import type { ResolvedTimeBasedPricing } from "./dynamic-pricing";

export type { ResolvedTimeBasedPricing } from "./dynamic-pricing";

const OPENAI_LONG_CONTEXT_TOKEN_THRESHOLD = 272000;

type UsageMetrics = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation_5m_input_tokens?: number;
  cache_creation_1h_input_tokens?: number;
  cache_ttl?: "5m" | "1h" | "mixed";
  cache_read_input_tokens?: number;
  // 图片 modality tokens（从 candidatesTokensDetails/promptTokensDetails 提取）
  input_image_tokens?: number;
  output_image_tokens?: number;
};

export interface ResolvedLongContextPricing {
  thresholdTokens: number;
  scope: "request" | "session";
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  cacheCreationInputTokenCost?: number;
  cacheCreationInputTokenCostAbove1hr?: number;
  cacheReadInputTokenCost?: number;
  /** 图片 token 单价；缺省时按模型图片 token 基础价，再缺省按本档文本单价 */
  inputImageCostPerToken?: number;
  outputImageCostPerToken?: number;
}

export interface RequestCostCalculationOptions {
  multiplier?: number;
  groupMultiplier?: number;
  context1mApplied?: boolean;
  priorityServiceTierApplied?: boolean;
  longContextPricing?: ResolvedLongContextPricing | null;
  /** 按请求完成时间命中的分时窗口；在阶梯价之后按计费桶相乘 */
  timeBasedPricing?: ResolvedTimeBasedPricing | null;
}

type RequestCostBreakdownOptions = Omit<
  RequestCostCalculationOptions,
  "multiplier" | "groupMultiplier"
>;

export interface LongContextPricingMatch {
  thresholdTokens: number;
  scope: "request" | "session";
  observedInputTokens: number;
  pricing: ResolvedLongContextPricing;
  /** true 表示本次请求未超阈值，而是因同会话此前命中 session 范围档位而沿用 */
  sticky: boolean;
}

interface FlatLongContextRates {
  threshold: number;
  input?: number;
  output?: number;
  cacheCreation?: number;
  cacheCreation1h?: number;
  cacheRead?: number;
}

/**
 * 是否配置了该平铺档位的可用价格：只认支持的计费字段，且价格在本次请求下确实可用
 *（缓存类平铺价需要对应的真实缓存基础价）。priority 字段只对 priority 请求计入。
 */
function hasFlatFields(
  priceData: ModelPriceData,
  suffix: "200k" | "272k",
  priorityServiceTierApplied: boolean
): boolean {
  const data = priceData as unknown as Record<string, unknown>;
  const usable = (key: string, withPriority: boolean) =>
    isFiniteNonNegativeNumber(data[`${key}_above_${suffix}_tokens`]) ||
    (withPriority &&
      priorityServiceTierApplied &&
      isFiniteNonNegativeNumber(data[`${key}_above_${suffix}_tokens_priority`]));
  const hasCacheCreationBase = priceData.cache_creation_input_token_cost != null;
  const hasCacheCreation1hBase =
    hasCacheCreationBase || priceData.cache_creation_input_token_cost_above_1hr != null;
  return (
    usable("input_cost_per_token", true) ||
    usable("output_cost_per_token", true) ||
    (hasCacheCreationBase && usable("cache_creation_input_token_cost", false)) ||
    (hasCacheCreation1hBase &&
      (usable("cache_creation_input_token_cost_above_1hr", false) ||
        usable("cache_creation_input_token_cost", false))) ||
    (hasRealCacheReadBase(priceData, priorityServiceTierApplied) &&
      usable("cache_read_input_token_cost", true))
  );
}

/**
 * 旧版平铺长上下文价：200K 与 272K 是两个独立档位，取本次请求越过的最高一档。
 * 272K 档未配置的分类沿用 200K 字段（历史行为）；仅越过 200K 时只用 200K 字段。
 * gpt 系列只有 200K 字段时按 272K 阈值生效（历史行为）。priority 字段只在 priority 请求时适用。
 */
function resolveFlatLongContextRates(
  priceData: ModelPriceData,
  priorityServiceTierApplied: boolean,
  triggerTokens: number
): FlatLongContextRates | null {
  const has272k = hasFlatFields(priceData, "272k", priorityServiceTierApplied);
  const has200k = hasFlatFields(priceData, "200k", priorityServiceTierApplied);
  if (!has272k && !has200k) return null;

  const modelFamily = typeof priceData.model_family === "string" ? priceData.model_family : "";
  const isGptFamily = modelFamily === "gpt" || modelFamily === "gpt-pro";
  const threshold200k =
    isGptFamily && !has272k ? OPENAI_LONG_CONTEXT_TOKEN_THRESHOLD : CONTEXT_1M_TOKEN_THRESHOLD;

  let use272k = false;
  if (has272k && triggerTokens > OPENAI_LONG_CONTEXT_TOKEN_THRESHOLD) {
    use272k = true;
  } else if (!(has200k && triggerTokens > threshold200k)) {
    return null;
  }

  const pick = (fields: {
    above272k?: number;
    above272kPriority?: number;
    above200k?: number;
    above200kPriority?: number;
  }) =>
    resolvePriorityAwareLongContextRate(
      priorityServiceTierApplied,
      use272k
        ? fields
        : { above200k: fields.above200k, above200kPriority: fields.above200kPriority }
    );

  const cacheCreation = use272k
    ? (priceData.cache_creation_input_token_cost_above_272k_tokens ??
      priceData.cache_creation_input_token_cost_above_200k_tokens)
    : priceData.cache_creation_input_token_cost_above_200k_tokens;
  const cacheCreation1h =
    (use272k
      ? (priceData.cache_creation_input_token_cost_above_1hr_above_272k_tokens ??
        priceData.cache_creation_input_token_cost_above_1hr_above_200k_tokens)
      : priceData.cache_creation_input_token_cost_above_1hr_above_200k_tokens) ?? cacheCreation;

  return {
    threshold: use272k ? OPENAI_LONG_CONTEXT_TOKEN_THRESHOLD : threshold200k,
    input: pick({
      above272k: priceData.input_cost_per_token_above_272k_tokens,
      above272kPriority: priceData.input_cost_per_token_above_272k_tokens_priority,
      above200k: priceData.input_cost_per_token_above_200k_tokens,
      above200kPriority: priceData.input_cost_per_token_above_200k_tokens_priority,
    }),
    output: pick({
      above272k: priceData.output_cost_per_token_above_272k_tokens,
      above272kPriority: priceData.output_cost_per_token_above_272k_tokens_priority,
      above200k: priceData.output_cost_per_token_above_200k_tokens,
      above200kPriority: priceData.output_cost_per_token_above_200k_tokens_priority,
    }),
    cacheCreation,
    cacheCreation1h,
    cacheRead: pick({
      above272k: priceData.cache_read_input_token_cost_above_272k_tokens,
      above272kPriority: priceData.cache_read_input_token_cost_above_272k_tokens_priority,
      above200k: priceData.cache_read_input_token_cost_above_200k_tokens,
      above200kPriority: priceData.cache_read_input_token_cost_above_200k_tokens_priority,
    }),
  };
}

/** 缓存读取的真实基础价：普通价，或 priority 请求下的 priority 缓存读取价 */
function hasRealCacheReadBase(
  priceData: ModelPriceData,
  priorityServiceTierApplied: boolean
): boolean {
  return (
    priceData.cache_read_input_token_cost != null ||
    (priorityServiceTierApplied && priceData.cache_read_input_token_cost_priority != null)
  );
}

/** 1h 缓存写入的真实基础价：1h 自身或 5m 基础价（1h 缺省时按 5m 回退） */
function hasRealCacheCreation1hBase(priceData: ModelPriceData): boolean {
  return (
    priceData.cache_creation_input_token_cost != null ||
    priceData.cache_creation_input_token_cost_above_1hr != null
  );
}

/** 平铺价在本次请求下是否真的会改变计费（与计费桶的适用条件一致） */
function flatRatesApply(
  priceData: ModelPriceData,
  rates: FlatLongContextRates,
  priorityServiceTierApplied: boolean
): boolean {
  return (
    isFiniteNonNegativeNumber(rates.input) ||
    isFiniteNonNegativeNumber(rates.output) ||
    (priceData.cache_creation_input_token_cost != null &&
      isFiniteNonNegativeNumber(rates.cacheCreation)) ||
    (hasRealCacheCreation1hBase(priceData) && isFiniteNonNegativeNumber(rates.cacheCreation1h)) ||
    (hasRealCacheReadBase(priceData, priorityServiceTierApplied) &&
      isFiniteNonNegativeNumber(rates.cacheRead))
  );
}

/**
 * 本次请求越过的最高 session 档位，与同会话已记录的档位取较大者。
 * 用于持久化/续期 session 粘性，与最终计费命中哪一档无关。
 */
export function resolveSessionTierToPersist(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  sessionStickyThresholdTokens?: number | null,
  priorityServiceTierApplied: boolean = false
): number | null {
  const tiers = resolveLongContextPricingTiers(priceData, priorityServiceTierApplied).filter(
    (tier) => tier.scope === "session"
  );
  if (tiers.length === 0) return null;
  const observed = getLongContextTriggerInputTokens(usage);
  let highest: number | null = null;
  for (const tier of tiers) {
    if (observed > tier.thresholdTokens) highest = tier.thresholdTokens;
  }
  if (
    typeof sessionStickyThresholdTokens === "number" &&
    tiers.some((tier) => tier.thresholdTokens === sessionStickyThresholdTokens) &&
    (highest === null || sessionStickyThresholdTokens > highest)
  ) {
    highest = sessionStickyThresholdTokens;
  }
  return highest;
}

/** 本次请求自身越过的全部 session 档位阈值（不含粘性沿用），用于记录各档位的生效时刻 */
export function resolveCrossedSessionTiers(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  priorityServiceTierApplied: boolean = false
): number[] {
  const observed = getLongContextTriggerInputTokens(usage);
  return resolveLongContextPricingTiers(priceData, priorityServiceTierApplied)
    .filter((tier) => tier.scope === "session" && observed > tier.thresholdTokens)
    .map((tier) => tier.thresholdTokens);
}

export interface MatchLongContextPricingOptions {
  /** 同会话此前命中的 session 范围档位阈值（来自 Redis） */
  sessionStickyThresholdTokens?: number | null;
  /** 是否按 priority 服务等级计费（决定旧版平铺 *_priority 字段是否适用） */
  priorityServiceTierApplied?: boolean;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeThresholdTokens(value: unknown): number | null {
  if (!isFiniteNonNegativeNumber(value) || value <= 0) {
    return null;
  }

  return Math.floor(value);
}

function getLongContextScope(value: unknown): "request" | "session" {
  return value === "session" ? "session" : "request";
}

function deriveMultiplier(explicitCost: unknown, baseCost: unknown): number | undefined {
  if (
    !isFiniteNonNegativeNumber(explicitCost) ||
    !isFiniteNonNegativeNumber(baseCost) ||
    baseCost <= 0
  ) {
    return undefined;
  }

  // 用 Decimal 计算，避免浮点误差（例如 0.0000015 / 0.000001 = 1.4999999999999998）
  return new Decimal(explicitCost).div(baseCost).toNumber();
}

function resolvePremiumUnitCost(input: {
  explicitCost: unknown;
  baseCost: number | undefined;
  explicitMultiplier: unknown;
  fallbackMultiplier?: number;
}): number | undefined {
  if (isFiniteNonNegativeNumber(input.explicitCost)) {
    return input.explicitCost;
  }

  if (!isFiniteNonNegativeNumber(input.baseCost)) {
    return undefined;
  }

  const multiplier = isFiniteNonNegativeNumber(input.explicitMultiplier)
    ? input.explicitMultiplier
    : input.fallbackMultiplier;

  if (!isFiniteNonNegativeNumber(multiplier)) {
    return undefined;
  }

  return new Decimal(input.baseCost).mul(multiplier).toNumber();
}

function multiplyCost(quantity: number | undefined, unitCost: number | undefined): Decimal {
  const qtyDecimal = quantity != null ? new Decimal(quantity) : null;
  const costDecimal = unitCost != null ? toDecimal(unitCost) : null;

  if (!qtyDecimal || !costDecimal) {
    return new Decimal(0);
  }

  return qtyDecimal.mul(costDecimal);
}

export function resolveLongContextPricing(
  priceData: ModelPriceData
): ResolvedLongContextPricing | null {
  const pricing = priceData.long_context_pricing;
  if (!pricing) {
    return null;
  }

  return resolveLongContextPricingEntry(priceData, pricing);
}

/**
 * 汇总 long_context_pricing 与 long_context_pricing_tiers 中所有有效档位，按阈值升序。
 * 阈值重复时保留先出现的（long_context_pricing 优先）。
 */
export function resolveLongContextPricingTiers(
  priceData: ModelPriceData,
  priorityServiceTierApplied: boolean = false
): ResolvedLongContextPricing[] {
  const candidates: unknown[] = [];
  if (priceData.long_context_pricing) {
    candidates.push(priceData.long_context_pricing);
  }
  if (Array.isArray(priceData.long_context_pricing_tiers)) {
    candidates.push(...priceData.long_context_pricing_tiers);
  }

  const byThreshold = new Map<number, ResolvedLongContextPricing>();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      continue;
    }
    const resolved = resolveLongContextPricingEntry(
      priceData,
      candidate as LongContextPricing,
      priorityServiceTierApplied
    );
    if (resolved && !byThreshold.has(resolved.thresholdTokens)) {
      byThreshold.set(resolved.thresholdTokens, resolved);
    }
  }

  return [...byThreshold.values()].sort((a, b) => a.thresholdTokens - b.thresholdTokens);
}

function resolveLongContextPricingEntry(
  priceData: ModelPriceData,
  pricing: LongContextPricing,
  priorityServiceTierApplied: boolean = false
): ResolvedLongContextPricing | null {
  const thresholdTokens = normalizeThresholdTokens(pricing.threshold_tokens);
  if (!thresholdTokens) {
    return null;
  }

  const baseInputCost = priceData.input_cost_per_token;
  const baseOutputCost = priceData.output_cost_per_token;
  const baseCacheCreation5mCost =
    priceData.cache_creation_input_token_cost ??
    (baseInputCost != null ? baseInputCost * 1.25 : undefined);
  const baseCacheCreation1hCost =
    priceData.cache_creation_input_token_cost_above_1hr ??
    (baseInputCost != null ? baseInputCost * 2 : undefined) ??
    baseCacheCreation5mCost;
  const baseCacheReadCost =
    priceData.cache_read_input_token_cost ??
    (baseInputCost != null
      ? baseInputCost * 0.1
      : baseOutputCost != null
        ? baseOutputCost * 0.1
        : undefined);

  const inputMultiplier =
    (isFiniteNonNegativeNumber(pricing.input_multiplier) ? pricing.input_multiplier : undefined) ??
    deriveMultiplier(pricing.input_cost_per_token, baseInputCost);
  const outputMultiplier =
    (isFiniteNonNegativeNumber(pricing.output_multiplier)
      ? pricing.output_multiplier
      : undefined) ?? deriveMultiplier(pricing.output_cost_per_token, baseOutputCost);
  const cacheCreationMultiplier =
    (isFiniteNonNegativeNumber(pricing.cache_creation_input_multiplier)
      ? pricing.cache_creation_input_multiplier
      : undefined) ?? inputMultiplier;
  const cacheCreation1hMultiplier =
    (isFiniteNonNegativeNumber(pricing.cache_creation_input_multiplier_above_1hr)
      ? pricing.cache_creation_input_multiplier_above_1hr
      : undefined) ?? cacheCreationMultiplier;
  // 缓存读取倍率优先取档位自己的显式缓存读取价推导；显式价存在但无法推导（基础价缺失或为 0）
  // 时不再回退到输入倍率，避免 priority 请求把输入倍率套到 priority 缓存读取价上
  const cacheReadMultiplier =
    (isFiniteNonNegativeNumber(pricing.cache_read_input_multiplier)
      ? pricing.cache_read_input_multiplier
      : undefined) ??
    deriveMultiplier(pricing.cache_read_input_token_cost, baseCacheReadCost) ??
    (isFiniteNonNegativeNumber(pricing.cache_read_input_token_cost) ? undefined : inputMultiplier);

  const inputCostPerToken = resolvePremiumUnitCost({
    explicitCost: pricing.input_cost_per_token,
    baseCost: baseInputCost,
    explicitMultiplier: pricing.input_multiplier,
    fallbackMultiplier: inputMultiplier,
  });
  const outputCostPerToken = resolvePremiumUnitCost({
    explicitCost: pricing.output_cost_per_token,
    baseCost: baseOutputCost,
    explicitMultiplier: pricing.output_multiplier,
    fallbackMultiplier: outputMultiplier,
  });
  const cacheCreationInputTokenCost = resolvePremiumUnitCost({
    explicitCost: pricing.cache_creation_input_token_cost,
    baseCost: baseCacheCreation5mCost,
    explicitMultiplier: pricing.cache_creation_input_multiplier,
    fallbackMultiplier: cacheCreationMultiplier,
  });
  const cacheCreationInputTokenCostAbove1hr = resolvePremiumUnitCost({
    explicitCost: pricing.cache_creation_input_token_cost_above_1hr,
    baseCost: baseCacheCreation1hCost,
    explicitMultiplier: pricing.cache_creation_input_multiplier_above_1hr,
    fallbackMultiplier: cacheCreation1hMultiplier,
  });
  const cacheReadInputTokenCost = resolvePremiumUnitCost({
    explicitCost: pricing.cache_read_input_token_cost,
    baseCost: baseCacheReadCost,
    explicitMultiplier: pricing.cache_read_input_multiplier,
    fallbackMultiplier: cacheReadMultiplier,
  });

  // priority 请求：档位的 *_priority 显式价优先；否则档位倍率作用在 priority 基础价上
  //（模型未配置 priority 基础价的分类保持普通档位价）。缓存写入没有 priority 价。
  const applyPriority = (
    normal: number | undefined,
    explicitPriority: unknown,
    priorityBase: unknown,
    multiplier: number | undefined
  ): number | undefined => {
    if (!priorityServiceTierApplied) return normal;
    if (isFiniteNonNegativeNumber(explicitPriority)) return explicitPriority;
    if (isFiniteNonNegativeNumber(priorityBase) && isFiniteNonNegativeNumber(multiplier)) {
      return new Decimal(priorityBase).mul(multiplier).toNumber();
    }
    return normal;
  };
  const effectiveInputCost = applyPriority(
    inputCostPerToken,
    pricing.input_cost_per_token_priority,
    priceData.input_cost_per_token_priority,
    inputMultiplier
  );
  const effectiveOutputCost = applyPriority(
    outputCostPerToken,
    pricing.output_cost_per_token_priority,
    priceData.output_cost_per_token_priority,
    outputMultiplier
  );
  const effectiveCacheReadCost = applyPriority(
    cacheReadInputTokenCost,
    pricing.cache_read_input_token_cost_priority,
    priceData.cache_read_input_token_cost_priority,
    cacheReadMultiplier
  );

  // 图片 token：档位显式价优先；否则档位输入 / 输出倍率作用在模型的图片 token 基础价上
  const inputImageCostPerToken = resolvePremiumUnitCost({
    explicitCost: pricing.input_cost_per_image_token,
    baseCost: priceData.input_cost_per_image_token,
    explicitMultiplier: pricing.input_multiplier,
    fallbackMultiplier: inputMultiplier,
  });
  const outputImageCostPerToken = resolvePremiumUnitCost({
    explicitCost: pricing.output_cost_per_image_token,
    baseCost: priceData.output_cost_per_image_token,
    explicitMultiplier: pricing.output_multiplier,
    fallbackMultiplier: outputMultiplier,
  });

  const hasResolvedPremiumCost = [
    inputImageCostPerToken,
    outputImageCostPerToken,
    effectiveInputCost,
    effectiveOutputCost,
    cacheCreationInputTokenCost,
    cacheCreationInputTokenCostAbove1hr,
    effectiveCacheReadCost,
  ].some(isFiniteNonNegativeNumber);

  if (!hasResolvedPremiumCost) {
    return null;
  }

  return {
    thresholdTokens,
    scope: getLongContextScope(pricing.scope),
    inputCostPerToken: effectiveInputCost,
    outputCostPerToken: effectiveOutputCost,
    cacheCreationInputTokenCost,
    cacheCreationInputTokenCostAbove1hr,
    cacheReadInputTokenCost: effectiveCacheReadCost,
    ...(inputImageCostPerToken !== undefined ? { inputImageCostPerToken } : {}),
    ...(outputImageCostPerToken !== undefined ? { outputImageCostPerToken } : {}),
  };
}

/**
 * Clamp a multiplier to a safe value. NaN, Infinity, or negative inputs fall
 * back to the provided default (1.0). Prevents poisoned multipliers from
 * propagating into Decimal arithmetic and cost storage.
 *
 * Exported so callers that persist multipliers alongside a cost value
 * (e.g. cost breakdown storage) can apply the same sanitization rules used
 * inside `calculateRequestCost`, ensuring
 * `total === base_total * provider_multiplier * group_multiplier`.
 */
export function sanitizeMultiplier(value: number | undefined, fallback: number = 1.0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function normalizeRequestCostOptions(
  multiplierOrOptions: number | RequestCostCalculationOptions = 1.0,
  context1mApplied: boolean = false,
  priorityServiceTierApplied: boolean = false
): Required<RequestCostCalculationOptions> {
  if (typeof multiplierOrOptions === "object" && multiplierOrOptions !== null) {
    return {
      multiplier: sanitizeMultiplier(multiplierOrOptions.multiplier),
      groupMultiplier: sanitizeMultiplier(multiplierOrOptions.groupMultiplier),
      context1mApplied: multiplierOrOptions.context1mApplied ?? false,
      priorityServiceTierApplied: multiplierOrOptions.priorityServiceTierApplied ?? false,
      longContextPricing: multiplierOrOptions.longContextPricing ?? null,
      timeBasedPricing: multiplierOrOptions.timeBasedPricing ?? null,
    };
  }

  return {
    multiplier: sanitizeMultiplier(multiplierOrOptions),
    groupMultiplier: 1.0,
    context1mApplied,
    priorityServiceTierApplied,
    longContextPricing: null,
    timeBasedPricing: null,
  };
}

function normalizeRequestCostBreakdownOptions(
  context1mAppliedOrOptions: boolean | RequestCostBreakdownOptions = false,
  priorityServiceTierApplied: boolean = false
): Required<RequestCostBreakdownOptions> {
  if (typeof context1mAppliedOrOptions === "object" && context1mAppliedOrOptions !== null) {
    return {
      context1mApplied: context1mAppliedOrOptions.context1mApplied ?? false,
      priorityServiceTierApplied: context1mAppliedOrOptions.priorityServiceTierApplied ?? false,
      longContextPricing: context1mAppliedOrOptions.longContextPricing ?? null,
      timeBasedPricing: context1mAppliedOrOptions.timeBasedPricing ?? null,
    };
  }

  return {
    context1mApplied: context1mAppliedOrOptions,
    priorityServiceTierApplied,
    longContextPricing: null,
    timeBasedPricing: null,
  };
}

function resolvePriorityAwareLongContextRate(
  priorityServiceTierApplied: boolean,
  fields: {
    above272k?: number;
    above272kPriority?: number;
    above200k?: number;
    above200kPriority?: number;
  }
): number | undefined {
  // 先取已选中的最高阈值（272K）自己的价格（priority 优先、再普通价），
  // 未配置的分类才回退到 200K 字段；低阈值的 priority 价不能盖过高阈值的普通价
  if (priorityServiceTierApplied) {
    return (
      fields.above272kPriority ?? fields.above272k ?? fields.above200kPriority ?? fields.above200k
    );
  }

  return fields.above272k ?? fields.above200k;
}

/**
 * 按 TTL 拆分缓存写入 token：显式的 5m/1h 字段之外，汇总值多出的部分按 cache_ttl 归入
 * 1h（cache_ttl = "1h"）或 5m。计费桶与零费用判断共用同一拆分。
 */
export function splitCacheCreationTokens(usage: UsageMetrics): {
  cache5mTokens: number | undefined;
  cache1hTokens: number | undefined;
} {
  let cache5mTokens = usage.cache_creation_5m_input_tokens;
  let cache1hTokens = usage.cache_creation_1h_input_tokens;

  if (typeof usage.cache_creation_input_tokens === "number") {
    const remaining =
      usage.cache_creation_input_tokens - (cache5mTokens ?? 0) - (cache1hTokens ?? 0);

    if (remaining > 0) {
      if (usage.cache_ttl === "1h") {
        cache1hTokens = (cache1hTokens ?? 0) + remaining;
      } else {
        cache5mTokens = (cache5mTokens ?? 0) + remaining;
      }
    }
  }

  return { cache5mTokens, cache1hTokens };
}

export function getLongContextTriggerInputTokens(
  usage: UsageMetrics,
  cache5mTokens?: number,
  cache1hTokens?: number
): number {
  // 汇总值与按 TTL 拆分的值取较大者：与计费桶一致（拆分值超过汇总值时按拆分值计费）
  const splitCacheCreationTokens =
    (cache5mTokens ?? usage.cache_creation_5m_input_tokens ?? 0) +
    (cache1hTokens ?? usage.cache_creation_1h_input_tokens ?? 0);
  const cacheCreationInputTokens =
    typeof usage.cache_creation_input_tokens === "number"
      ? Math.max(usage.cache_creation_input_tokens, splitCacheCreationTokens)
      : splitCacheCreationTokens;

  return (
    (usage.input_tokens ?? 0) +
    cacheCreationInputTokens +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.input_image_tokens ?? 0)
  );
}

/**
 * 未命中结构化档位时，旧版平铺 200K/272K 价是否改变了本次计费；返回生效的平铺阈值（用于审计）。
 */
export function matchFlatLongContextThreshold(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  priorityServiceTierApplied: boolean = false
): number | null {
  const { cache5mTokens, cache1hTokens } = splitCacheCreationTokens(usage);
  const rates = resolveFlatLongContextRates(
    priceData,
    priorityServiceTierApplied,
    getLongContextTriggerInputTokens(usage, cache5mTokens, cache1hTokens)
  );
  return rates && flatRatesApply(priceData, rates, priorityServiceTierApplied)
    ? rates.threshold
    : null;
}

/**
 * 整单跳档：取输入上下文超过的最高档位。
 * 若同会话此前命中过更高的 session 范围档位，则沿用该档位（sticky）。
 */
export function matchLongContextPricing(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  options: MatchLongContextPricingOptions = {}
): LongContextPricingMatch | null {
  const tiers = resolveLongContextPricingTiers(
    priceData,
    options.priorityServiceTierApplied === true
  );
  if (tiers.length === 0) {
    return null;
  }

  const observedInputTokens = getLongContextTriggerInputTokens(usage);
  let matched: ResolvedLongContextPricing | null = null;
  for (const tier of tiers) {
    if (observedInputTokens > tier.thresholdTokens) {
      matched = tier;
    }
  }

  let sticky = false;
  const stickyThreshold = options.sessionStickyThresholdTokens;
  if (typeof stickyThreshold === "number") {
    const stickyTier = tiers.find(
      (tier) => tier.scope === "session" && tier.thresholdTokens === stickyThreshold
    );
    if (stickyTier && (!matched || stickyTier.thresholdTokens > matched.thresholdTokens)) {
      matched = stickyTier;
      sticky = true;
    }
  }

  if (!matched) {
    return null;
  }

  // 旧版平铺字段（above_200k/272k）也是一个档位：若它的阈值更高且已越过，由它计费
  const flatRates = resolveFlatLongContextRates(
    priceData,
    options.priorityServiceTierApplied === true,
    observedInputTokens
  );
  if (
    flatRates &&
    flatRates.threshold > matched.thresholdTokens &&
    flatRatesApply(priceData, flatRates, options.priorityServiceTierApplied === true)
  ) {
    return null;
  }

  return {
    thresholdTokens: matched.thresholdTokens,
    scope: matched.scope,
    observedInputTokens,
    pricing: matched,
    sticky,
  };
}

export interface CostBreakdown {
  input: number;
  output: number;
  /** Aggregate of 5m + 1h cache creation cost (kept for Langfuse back-compat). */
  cache_creation: number;
  /** Cache creation cost for 5-minute TTL tokens only. */
  cache_creation_5m: number;
  /** Cache creation cost for 1-hour TTL tokens only. */
  cache_creation_1h: number;
  cache_read: number;
  total: number;
}

interface CostBuckets {
  input: Decimal;
  output: Decimal;
  cacheCreation5m: Decimal;
  cacheCreation1h: Decimal;
  cacheRead: Decimal;
  /** 每个有用量的计费项实际使用的单价与是否被动态定价置 0（用于判断零费用是否“算出来的”） */
  usedRates: UsedRate[];
}

interface UsedRate {
  /** 应用分时倍率前的单价；undefined 表示价格缺失 */
  unitCost: number | undefined;
  /** 单价来自长上下文档位（结构化档位或旧版平铺 200K/272K 价） */
  fromTier: boolean;
  /** 该计费项适用的分时倍率（未命中窗口为 1） */
  windowMultiplier: number;
}

/** 零费用的计算依据：仅当总价为 0 时记录 */
export interface ZeroCostEvidence {
  /**
   * true：每个有用量的计费项单价都为 0（显式 0 价或分时 0 倍率），且至少一项由动态定价
   * （分时 0 倍率 / 档位 0 价）置 0。false：零费用来自价格缺失或与动态定价无关。
   */
  intentional: boolean;
}

const zeroCostEvidence = new WeakMap<Decimal, ZeroCostEvidence>();

/** calculateRequestCost 返回 0 时附带的计算依据；非 0 或非该函数返回值时为 undefined */
export function getZeroCostEvidence(cost: Decimal): ZeroCostEvidence | undefined {
  return zeroCostEvidence.get(cost);
}

function evaluateZeroCostEvidence(usedRates: readonly UsedRate[]): ZeroCostEvidence {
  if (usedRates.length === 0) return { intentional: false };
  let dynamicZero = false;
  for (const rate of usedRates) {
    const windowZero = rate.windowMultiplier === 0;
    const rateZero = rate.unitCost === 0;
    if (!windowZero && !rateZero) return { intentional: false };
    if (windowZero || (rateZero && rate.fromTier)) dynamicZero = true;
  }
  return { intentional: dynamicZero };
}

/**
 * 计算各计费桶的原始费用（未取整、未乘供应商/分组倍率）。
 * 顺序：基础价 / priority -> 长上下文档位（整单跳档）-> 分时倍率。
 */
function computeCostBuckets(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  options: Required<RequestCostBreakdownOptions>
): CostBuckets {
  let inputBucket = new Decimal(0);
  let outputBucket = new Decimal(0);
  let cacheCreation5mBucket = new Decimal(0);
  let cacheCreation1hBucket = new Decimal(0);
  let cacheReadBucket = new Decimal(0);

  const baseInputCostPerToken = priceData.input_cost_per_token;
  const baseOutputCostPerToken = priceData.output_cost_per_token;
  const inputCostPerToken =
    options.priorityServiceTierApplied &&
    typeof priceData.input_cost_per_token_priority === "number"
      ? priceData.input_cost_per_token_priority
      : baseInputCostPerToken;
  const outputCostPerToken =
    options.priorityServiceTierApplied &&
    typeof priceData.output_cost_per_token_priority === "number"
      ? priceData.output_cost_per_token_priority
      : baseOutputCostPerToken;
  const inputCostPerRequest = priceData.input_cost_per_request;
  const longContextPricing = options.longContextPricing;

  // Per-request cost -> input bucket
  if (
    typeof inputCostPerRequest === "number" &&
    Number.isFinite(inputCostPerRequest) &&
    inputCostPerRequest >= 0
  ) {
    const requestCost = toDecimal(inputCostPerRequest);
    if (requestCost) {
      inputBucket = inputBucket.add(requestCost);
    }
  }

  const cacheCreation5mCost =
    priceData.cache_creation_input_token_cost ??
    (baseInputCostPerToken != null ? baseInputCostPerToken * 1.25 : undefined);

  const cacheCreation1hCost =
    priceData.cache_creation_input_token_cost_above_1hr ??
    (baseInputCostPerToken != null ? baseInputCostPerToken * 2 : undefined) ??
    cacheCreation5mCost;

  const cacheReadCost =
    (options.priorityServiceTierApplied &&
    typeof priceData.cache_read_input_token_cost_priority === "number"
      ? priceData.cache_read_input_token_cost_priority
      : priceData.cache_read_input_token_cost) ??
    (baseInputCostPerToken != null
      ? baseInputCostPerToken * 0.1
      : baseOutputCostPerToken != null
        ? baseOutputCostPerToken * 0.1
        : undefined);

  // Derive cache creation tokens by TTL
  const { cache5mTokens, cache1hTokens } = splitCacheCreationTokens(usage);

  // 旧版平铺 200K/272K 字段：按本次请求越过的最高平铺阈值取价。命中结构化档位时，
  // 只有阈值相同的平铺价可补足档位未指定的分类；更低阈值的平铺价不混入。
  // 命中结构化档位（含 session 粘性沿用）时，按“已越过该档位阈值”解析平铺价，使粘性请求与
  // 当初越过阈值的请求得到相同的同阈值补充价，而不取决于本次请求的输入规模
  const observedTriggerTokens = getLongContextTriggerInputTokens(
    usage,
    cache5mTokens,
    cache1hTokens
  );
  const flatRates = resolveFlatLongContextRates(
    priceData,
    options.priorityServiceTierApplied,
    longContextPricing
      ? Math.max(observedTriggerTokens, longContextPricing.thresholdTokens + 1)
      : observedTriggerTokens
  );
  const flatApplies =
    flatRates !== null &&
    (!longContextPricing || longContextPricing.thresholdTokens === flatRates.threshold);
  const longContextThresholdExceeded = flatApplies;
  const inputAboveThreshold = flatApplies ? flatRates.input : undefined;
  const outputAboveThreshold = flatApplies ? flatRates.output : undefined;
  const cacheCreationAboveThreshold = flatApplies ? flatRates.cacheCreation : undefined;
  const cacheCreation1hAboveThreshold = flatApplies ? flatRates.cacheCreation1h : undefined;
  const cacheReadAboveThreshold = flatApplies ? flatRates.cacheRead : undefined;
  const hasRealCacheCreationBase = priceData.cache_creation_input_token_cost != null;
  const realCacheReadBase = hasRealCacheReadBase(
    priceData,
    options.priorityServiceTierApplied === true
  );
  const effectiveInputCostPerToken =
    longContextPricing?.inputCostPerToken ??
    (longContextThresholdExceeded && inputAboveThreshold != null
      ? inputAboveThreshold
      : inputCostPerToken);
  const effectiveOutputCostPerToken =
    longContextPricing?.outputCostPerToken ??
    (longContextThresholdExceeded && outputAboveThreshold != null
      ? outputAboveThreshold
      : outputCostPerToken);

  const timeBasedPricingForRates = options.timeBasedPricing;
  const usedRates: UsedRate[] = [];
  const noteRate = (
    quantity: number | undefined,
    unitCost: number | undefined,
    fromTier: boolean,
    windowMultiplier: number | undefined
  ) => {
    if (quantity == null || !(quantity > 0)) return;
    usedRates.push({ unitCost, fromTier, windowMultiplier: windowMultiplier ?? 1 });
  };
  if (
    typeof inputCostPerRequest === "number" &&
    Number.isFinite(inputCostPerRequest) &&
    inputCostPerRequest >= 0
  ) {
    noteRate(1, inputCostPerRequest, false, timeBasedPricingForRates?.inputMultiplier);
  }

  // Input tokens -> input bucket
  // 注意：一旦请求的“输入上下文总量”超过阈值，供应商官方定价按整次请求的全量 token
  // 应用 long-context 价格，而不是仅对超过阈值的部分加价。
  if (
    longContextPricing &&
    longContextPricing.inputCostPerToken != null &&
    usage.input_tokens != null
  ) {
    inputBucket = inputBucket.add(
      multiplyCost(usage.input_tokens, longContextPricing.inputCostPerToken)
    );
    noteRate(
      usage.input_tokens,
      longContextPricing.inputCostPerToken,
      true,
      timeBasedPricingForRates?.inputMultiplier
    );
  } else if (
    longContextThresholdExceeded &&
    inputAboveThreshold != null &&
    usage.input_tokens != null
  ) {
    inputBucket = inputBucket.add(multiplyCost(usage.input_tokens, inputAboveThreshold));
    noteRate(
      usage.input_tokens,
      inputAboveThreshold,
      true,
      timeBasedPricingForRates?.inputMultiplier
    );
  } else {
    inputBucket = inputBucket.add(multiplyCost(usage.input_tokens, inputCostPerToken));
    noteRate(
      usage.input_tokens,
      inputCostPerToken,
      false,
      timeBasedPricingForRates?.inputMultiplier
    );
  }

  // Output tokens -> output bucket
  // 与 input 相同：阈值判断基于整次请求的输入上下文，而不是 output bucket 自己的 token 数。
  if (
    longContextPricing &&
    longContextPricing.outputCostPerToken != null &&
    usage.output_tokens != null
  ) {
    outputBucket = outputBucket.add(
      multiplyCost(usage.output_tokens, longContextPricing.outputCostPerToken)
    );
    noteRate(
      usage.output_tokens,
      longContextPricing.outputCostPerToken,
      true,
      timeBasedPricingForRates?.outputMultiplier
    );
  } else if (
    longContextThresholdExceeded &&
    outputAboveThreshold != null &&
    usage.output_tokens != null
  ) {
    outputBucket = outputBucket.add(multiplyCost(usage.output_tokens, outputAboveThreshold));
    noteRate(
      usage.output_tokens,
      outputAboveThreshold,
      true,
      timeBasedPricingForRates?.outputMultiplier
    );
  } else {
    outputBucket = outputBucket.add(multiplyCost(usage.output_tokens, outputCostPerToken));
    noteRate(
      usage.output_tokens,
      outputCostPerToken,
      false,
      timeBasedPricingForRates?.outputMultiplier
    );
  }

  // Cache costs

  // Cache creation 5m -> cache_creation_5m bucket
  if (
    longContextPricing &&
    longContextPricing.cacheCreationInputTokenCost != null &&
    cache5mTokens != null
  ) {
    cacheCreation5mBucket = cacheCreation5mBucket.add(
      multiplyCost(cache5mTokens, longContextPricing.cacheCreationInputTokenCost)
    );
    noteRate(
      cache5mTokens,
      longContextPricing.cacheCreationInputTokenCost,
      true,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  } else if (
    longContextThresholdExceeded &&
    hasRealCacheCreationBase &&
    cacheCreationAboveThreshold != null &&
    cache5mTokens != null
  ) {
    cacheCreation5mBucket = cacheCreation5mBucket.add(
      multiplyCost(cache5mTokens, cacheCreationAboveThreshold)
    );
    noteRate(
      cache5mTokens,
      cacheCreationAboveThreshold,
      true,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  } else {
    cacheCreation5mBucket = cacheCreation5mBucket.add(
      multiplyCost(cache5mTokens, cacheCreation5mCost)
    );
    noteRate(
      cache5mTokens,
      cacheCreation5mCost,
      false,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  }

  // Cache creation 1h -> cache_creation_1h bucket
  if (
    longContextPricing &&
    longContextPricing.cacheCreationInputTokenCostAbove1hr != null &&
    cache1hTokens != null
  ) {
    cacheCreation1hBucket = cacheCreation1hBucket.add(
      multiplyCost(cache1hTokens, longContextPricing.cacheCreationInputTokenCostAbove1hr)
    );
    noteRate(
      cache1hTokens,
      longContextPricing.cacheCreationInputTokenCostAbove1hr,
      true,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  } else if (
    longContextThresholdExceeded &&
    hasRealCacheCreation1hBase(priceData) &&
    cacheCreation1hAboveThreshold != null &&
    cache1hTokens != null
  ) {
    cacheCreation1hBucket = cacheCreation1hBucket.add(
      multiplyCost(cache1hTokens, cacheCreation1hAboveThreshold)
    );
    noteRate(
      cache1hTokens,
      cacheCreation1hAboveThreshold,
      true,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  } else {
    cacheCreation1hBucket = cacheCreation1hBucket.add(
      multiplyCost(cache1hTokens, cacheCreation1hCost)
    );
    noteRate(
      cache1hTokens,
      cacheCreation1hCost,
      false,
      timeBasedPricingForRates?.cacheCreationMultiplier
    );
  }

  // Cache read -> cache_read bucket
  if (
    longContextPricing &&
    longContextPricing.cacheReadInputTokenCost != null &&
    usage.cache_read_input_tokens != null
  ) {
    cacheReadBucket = cacheReadBucket.add(
      multiplyCost(usage.cache_read_input_tokens, longContextPricing.cacheReadInputTokenCost)
    );
    noteRate(
      usage.cache_read_input_tokens,
      longContextPricing.cacheReadInputTokenCost,
      true,
      timeBasedPricingForRates?.cacheReadMultiplier
    );
  } else if (
    longContextThresholdExceeded &&
    realCacheReadBase &&
    cacheReadAboveThreshold != null &&
    usage.cache_read_input_tokens != null
  ) {
    cacheReadBucket = cacheReadBucket.add(
      multiplyCost(usage.cache_read_input_tokens, cacheReadAboveThreshold)
    );
    noteRate(
      usage.cache_read_input_tokens,
      cacheReadAboveThreshold,
      true,
      timeBasedPricingForRates?.cacheReadMultiplier
    );
  } else {
    cacheReadBucket = cacheReadBucket.add(
      multiplyCost(usage.cache_read_input_tokens, cacheReadCost)
    );
    noteRate(
      usage.cache_read_input_tokens,
      cacheReadCost,
      false,
      timeBasedPricingForRates?.cacheReadMultiplier
    );
  }

  // Image tokens -> respective buckets
  // 命中档位时优先使用档位的图片 token 价；否则图片专属价；都没有时按本次请求实际适用的
  // 文本单价（含长上下文档位）
  if (usage.output_image_tokens != null && usage.output_image_tokens > 0) {
    const tierImageCost = longContextPricing?.outputImageCostPerToken;
    const imageCostPerToken =
      tierImageCost ?? priceData.output_cost_per_image_token ?? effectiveOutputCostPerToken;
    outputBucket = outputBucket.add(multiplyCost(usage.output_image_tokens, imageCostPerToken));
    noteRate(
      usage.output_image_tokens,
      imageCostPerToken,
      tierImageCost != null ||
        (priceData.output_cost_per_image_token == null &&
          (longContextPricing?.outputCostPerToken != null ||
            (longContextThresholdExceeded && outputAboveThreshold != null))),
      timeBasedPricingForRates?.outputMultiplier
    );
  }

  if (usage.input_image_tokens != null && usage.input_image_tokens > 0) {
    const tierImageCost = longContextPricing?.inputImageCostPerToken;
    const imageCostPerToken =
      tierImageCost ?? priceData.input_cost_per_image_token ?? effectiveInputCostPerToken;
    inputBucket = inputBucket.add(multiplyCost(usage.input_image_tokens, imageCostPerToken));
    noteRate(
      usage.input_image_tokens,
      imageCostPerToken,
      tierImageCost != null ||
        (priceData.input_cost_per_image_token == null &&
          (longContextPricing?.inputCostPerToken != null ||
            (longContextThresholdExceeded && inputAboveThreshold != null))),
      timeBasedPricingForRates?.inputMultiplier
    );
  }

  const timeBasedPricing = options.timeBasedPricing;
  if (timeBasedPricing) {
    inputBucket = inputBucket.mul(new Decimal(timeBasedPricing.inputMultiplier));
    outputBucket = outputBucket.mul(new Decimal(timeBasedPricing.outputMultiplier));
    cacheCreation5mBucket = cacheCreation5mBucket.mul(
      new Decimal(timeBasedPricing.cacheCreationMultiplier)
    );
    cacheCreation1hBucket = cacheCreation1hBucket.mul(
      new Decimal(timeBasedPricing.cacheCreationMultiplier)
    );
    cacheReadBucket = cacheReadBucket.mul(new Decimal(timeBasedPricing.cacheReadMultiplier));
  }

  return {
    input: inputBucket,
    output: outputBucket,
    cacheCreation5m: cacheCreation5mBucket,
    cacheCreation1h: cacheCreation1hBucket,
    cacheRead: cacheReadBucket,
    usedRates,
  };
}

/**
 * Calculate cost breakdown by category (always raw cost, multiplier=1.0).
 * Returns per-category costs as plain numbers.
 */
export function calculateRequestCostBreakdown(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  context1mAppliedOrOptions: boolean | RequestCostBreakdownOptions = false,
  priorityServiceTierApplied: boolean = false
): CostBreakdown {
  const options = normalizeRequestCostBreakdownOptions(
    context1mAppliedOrOptions,
    priorityServiceTierApplied
  );
  const buckets = computeCostBuckets(usage, priceData, options);
  const cacheCreationBucket = buckets.cacheCreation5m.add(buckets.cacheCreation1h);
  const total = buckets.input.add(buckets.output).add(cacheCreationBucket).add(buckets.cacheRead);

  return {
    input: buckets.input.toDecimalPlaces(COST_SCALE).toNumber(),
    output: buckets.output.toDecimalPlaces(COST_SCALE).toNumber(),
    cache_creation: cacheCreationBucket.toDecimalPlaces(COST_SCALE).toNumber(),
    cache_creation_5m: buckets.cacheCreation5m.toDecimalPlaces(COST_SCALE).toNumber(),
    cache_creation_1h: buckets.cacheCreation1h.toDecimalPlaces(COST_SCALE).toNumber(),
    cache_read: buckets.cacheRead.toDecimalPlaces(COST_SCALE).toNumber(),
    total: total.toDecimalPlaces(COST_SCALE).toNumber(),
  };
}

/**
 * 计算单次请求的费用
 * @param usage - token使用量
 * @param priceData - 模型价格数据
 * @param multiplier - 成本倍率（默认 1.0，表示官方价格）
 * @param context1mApplied - 是否应用了1M上下文窗口（保留兼容；不再单独触发本地硬编码加价）
 * @returns 费用（美元），保留 15 位小数
 */
export function calculateRequestCost(
  usage: UsageMetrics,
  priceData: ModelPriceData,
  multiplierOrOptions: number | RequestCostCalculationOptions = 1.0,
  context1mApplied: boolean = false,
  priorityServiceTierApplied: boolean = false
): Decimal {
  const options = normalizeRequestCostOptions(
    multiplierOrOptions,
    context1mApplied,
    priorityServiceTierApplied
  );
  const buckets = computeCostBuckets(usage, priceData, options);
  const total = buckets.input
    .add(buckets.output)
    .add(buckets.cacheCreation5m)
    .add(buckets.cacheCreation1h)
    .add(buckets.cacheRead);

  // Apply provider and group multipliers
  const multiplierDecimal = new Decimal(options.multiplier);
  const groupMultiplierDecimal = new Decimal(options.groupMultiplier);
  const cost = total.mul(multiplierDecimal).mul(groupMultiplierDecimal).toDecimalPlaces(COST_SCALE);
  if (cost.eq(0)) {
    // 供应商 / 分组倍率为 0 导致的零费用不算“动态定价算出的 0”
    zeroCostEvidence.set(
      cost,
      total.eq(0) ? evaluateZeroCostEvidence(buckets.usedRates) : { intentional: false }
    );
  }
  return cost;
}
