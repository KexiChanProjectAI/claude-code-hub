/**
 * CPT v1 -> 内部 ModelPriceData 转换器。
 *
 * 新云端价格表以「模型 x 多 provider 报价 x 价格轨道」组织,价格为 decimal 字符串
 * (per_M_tokens 等单位);内部计费管线使用 per-token 的 number 字段。本模块将
 * 每个模型转换为一条以裸模型名(canonical model_name)为键的 ModelPriceData:
 * - 顶层字段来自默认报价(第一个 official 变体,否则第一个变体)
 * - pricing 映射保留每个 provider 变体的转换结果(多来源价格选择/对比/固化用)
 * - tracks 中可识别的分层(>200K / >272K / priority 服务档)映射为既有分层字段
 */
import { logger } from "@/lib/logger";
import { iconFileForVendor, type VendorIconFileEntry } from "@/lib/model-vendor/vendor-icon-files";
import { vendorDisplayName } from "@/lib/model-vendor/vendor-inference";
import { MAX_LONG_CONTEXT_THRESHOLD_TOKENS } from "@/lib/utils/dynamic-pricing";
import type { ModelPriceData } from "@/types/model-price";
import type {
  CptCharge,
  CptModelEntry,
  CptPricingVariant,
  CptProviderInfo,
  CptTable,
  CptTrack,
  CptTrackTrigger,
} from "./cpt-schema";

const MILLION = 1_000_000;

/**
 * 精确阈值(按"严格大于"换算后):只有 >200000 用 200K 平铺字段、>272000 用 272K 平铺字段。
 * inclusive(>=)阈值先换算为 threshold - 1,所以 >=200000(即 >199999)与 >200001
 * 等都按自定义档位精确计费,不提前或推后一个 token。
 */
const TIER_200K_STRICT = 200000;
const TIER_272K_STRICT = 272000;

export interface CloudVendorSummary {
  vendor: string;
  name: string;
  icon?: string;
  iconMono?: boolean;
  modelCount: number;
}

export interface ConvertedCptTable {
  models: Record<string, ModelPriceData>;
  vendors: CloudVendorSummary[];
  providers: Record<string, CptProviderInfo>;
  version: string;
  currency: string;
  refreshedAt: string;
  /**
   * 未能完整转换的模型(含其别名,trim 后的名字 -> 原因码):解析阶段数据畸形或转换抛错。
   * 它们不在 models 中;同步时必须保留数据库原记录,且不记录成功指纹。
   */
  failures: Record<string, string>;
}

/** 十进制数字串(可带符号、小数与指数);拒绝 "0x10"、"Infinity"、空白等 Number() 能吞下的写法 */
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseDecimal(value: string | undefined): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 合法的非负价格/倍率 */
function isNonNegativeDecimal(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parsed = parseDecimal(value);
  return parsed !== null && parsed >= 0;
}

/** 浮点乘算后收敛精度,避免 0.1*3 之类的长尾污染存储 */
function roundPrecision(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value === 0) return 0;
  return Number(value.toPrecision(12));
}

type ChargeFieldTarget = { kind: "per_token"; field: string } | { kind: "scalar"; field: string };

/** per_M_tokens 计费维度 -> 内部 per-token 字段 */
const TOKEN_CHARGE_FIELDS: Record<string, string> = {
  prompt: "input_cost_per_token",
  completion: "output_cost_per_token",
  cache_read: "cache_read_input_token_cost",
  cache_write: "cache_creation_input_token_cost",
  cache_write_1h: "cache_creation_input_token_cost_above_1hr",
};

/** 图片 token 计费维度 -> 档位字段名(平铺 200K/272K 字段没有这两个维度) */
const IMAGE_TOKEN_TIER_FIELD_BY_CHARGE: Record<string, string> = {
  image_input: "input_cost_per_image_token",
  image_output: "output_cost_per_image_token",
};

/** 自定义阈值档位(long_context_pricing_tiers)可映射的 per_M_tokens 计费维度 -> 档位字段名 */
const CUSTOM_TIER_FIELD_BY_CHARGE: Record<string, string> = {
  ...TOKEN_CHARGE_FIELDS,
  ...IMAGE_TOKEN_TIER_FIELD_BY_CHARGE,
};

/** 分层轨道可映射的计费维度 -> 200K/272K 字段名 */
const TIER_FIELD_BY_CHARGE: Record<string, { above200k: string; above272k: string }> = {
  prompt: {
    above200k: "input_cost_per_token_above_200k_tokens",
    above272k: "input_cost_per_token_above_272k_tokens",
  },
  completion: {
    above200k: "output_cost_per_token_above_200k_tokens",
    above272k: "output_cost_per_token_above_272k_tokens",
  },
  cache_read: {
    above200k: "cache_read_input_token_cost_above_200k_tokens",
    above272k: "cache_read_input_token_cost_above_272k_tokens",
  },
  cache_write: {
    above200k: "cache_creation_input_token_cost_above_200k_tokens",
    above272k: "cache_creation_input_token_cost_above_272k_tokens",
  },
  cache_write_1h: {
    above200k: "cache_creation_input_token_cost_above_1hr_above_200k_tokens",
    above272k: "cache_creation_input_token_cost_above_1hr_above_272k_tokens",
  },
};

/** priority 服务档可映射的计费维度 -> priority 字段名(含分层组合) */
const PRIORITY_FIELD_BY_CHARGE: Record<
  string,
  { base: string; above200k?: string; above272k?: string }
> = {
  prompt: {
    base: "input_cost_per_token_priority",
    above200k: "input_cost_per_token_above_200k_tokens_priority",
    above272k: "input_cost_per_token_above_272k_tokens_priority",
  },
  completion: {
    base: "output_cost_per_token_priority",
    above200k: "output_cost_per_token_above_200k_tokens_priority",
    above272k: "output_cost_per_token_above_272k_tokens_priority",
  },
  cache_read: {
    base: "cache_read_input_token_cost_priority",
    above200k: "cache_read_input_token_cost_above_200k_tokens_priority",
    above272k: "cache_read_input_token_cost_above_272k_tokens_priority",
  },
};

function chargeTarget(chargeKey: string, charge: CptCharge): ChargeFieldTarget | null {
  if (charge.unit === "per_M_tokens") {
    const tokenField = TOKEN_CHARGE_FIELDS[chargeKey];
    if (tokenField) return { kind: "per_token", field: tokenField };
    if (chargeKey === "image_input")
      return { kind: "per_token", field: "input_cost_per_image_token" };
    if (chargeKey === "image_output") {
      return { kind: "per_token", field: "output_cost_per_image_token" };
    }
    return null;
  }
  if (charge.unit === "per_image") {
    if (chargeKey === "image_input") return { kind: "scalar", field: "input_cost_per_image" };
    if (chargeKey === "image_output" || chargeKey.startsWith("image_output")) {
      // 仅取无尺寸后缀的基础档;带尺寸变体(image_output_1024x1536 等)跳过
      if (chargeKey !== "image_output") return null;
      return { kind: "scalar", field: "output_cost_per_image" };
    }
    return null;
  }
  if (charge.unit === "per_request" && chargeKey === "request") {
    return { kind: "scalar", field: "input_cost_per_request" };
  }
  return null;
}

/** track factor 解析:charge_factors 覆盖默认 factor */
function trackFactorFor(track: CptTrack, chargeKey: string): number | null {
  const explicit = track.charge_factors?.[chargeKey];
  if (explicit !== undefined) return parseDecimal(explicit);
  return parseDecimal(track.factor);
}

type TrackClass =
  | { kind: "default" }
  | { kind: "tier"; tier: "200k" | "272k" }
  | { kind: "priority" }
  | { kind: "priority_tier"; tier: "200k" | "272k" }
  | { kind: "custom_tier"; thresholdTokens: number; priority: boolean }
  | { kind: "unsupported"; reason: UnsupportedTrackReason };

export type UnsupportedTrackReason =
  | "invalid_threshold"
  | "restricting_header"
  | "unknown_trigger"
  | "malformed_track"
  | "duplicate_track"
  | "no_billing_trigger";

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 轨道去重键:归一后的(阈值, 服务档)。同键的多条轨道只取轨道顺序中的第一条,
 * 整条轨道一起生效(文字、缓存、图片价格不会来自不同轨道)。
 */
function trackDedupeKey(classified: TrackClass): string | null {
  switch (classified.kind) {
    case "custom_tier":
      return `${classified.thresholdTokens}:${classified.priority ? "priority" : "standard"}`;
    case "tier":
    case "priority_tier": {
      const threshold = classified.tier === "200k" ? TIER_200K_STRICT : TIER_272K_STRICT;
      return `${threshold}:${classified.kind === "priority_tier" ? "priority" : "standard"}`;
    }
    case "priority":
      return "base:priority";
    default:
      return null;
  }
}

function classifyThreshold(strictThreshold: number): "200k" | "272k" | null {
  if (strictThreshold === TIER_200K_STRICT) return "200k";
  if (strictThreshold === TIER_272K_STRICT) return "272k";
  return null;
}

/**
 * input_tokens_above 阈值换算为内部计费的"严格大于"阈值:inclusive(>=)阈值为
 * threshold - 1。非法或超过上限(脏数据)返回 null。
 */
function normalizeStrictThreshold(trigger: CptTrackTrigger): number | null {
  const threshold = trigger.threshold;
  if (
    typeof threshold !== "number" ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    threshold > MAX_LONG_CONTEXT_THRESHOLD_TOKENS
  ) {
    return null;
  }
  // 只有布尔 true 才是 >=;"false" 之类的字符串由 findMalformedPricingValue 判为畸形
  const normalized = Math.floor(threshold) - (trigger.inclusive === true ? 1 : 0);
  return normalized > 0 ? normalized : null;
}

function isPriorityTrigger(trigger: CptTrackTrigger): boolean {
  return (
    trigger.kind === "body_matches" &&
    trigger.field === "service_tier" &&
    typeof trigger.pattern === "string" &&
    /priority/.test(trigger.pattern)
  );
}

/**
 * Claude 1M 上下文 beta header(anthropic-beta: context-1m-*)。它只在长上下文请求里出现,
 * 与 tokens 阈值组合时视为辅助条件:计费按 tokens 阈值判断即可。
 * 其他 header 条件会限制轨道适用范围,而内部价格字段无法表达,整条轨道跳过。
 */
function isLongContextHeaderTrigger(trigger: CptTrackTrigger): boolean {
  return (
    trigger.kind === "header_matches" &&
    typeof trigger.header === "string" &&
    trigger.header.toLowerCase() === "anthropic-beta" &&
    typeof trigger.pattern === "string" &&
    trigger.pattern.includes("context-1m")
  );
}

/**
 * 轨道归类。triggers 为"同时满足"(AND)语义:多个 tokens 阈值取最严格(最大)的那个。
 * 无法用内部价格字段表达的轨道返回 unsupported 并给出原因。
 */
export function classifyTrack(track: CptTrack): TrackClass {
  // 缺失或畸形的 triggers 不能当作无条件默认轨道(否则会改写基础价)
  if (!isRecordLike(track) || !Array.isArray(track.triggers)) {
    return { kind: "unsupported", reason: "malformed_track" };
  }
  const triggers = track.triggers;
  if (triggers.some((trigger) => !isRecordLike(trigger) || typeof trigger.kind !== "string")) {
    return { kind: "unsupported", reason: "malformed_track" };
  }
  if (triggers.length === 0) return { kind: "default" };

  let strictThreshold: number | null = null;
  let priority = false;

  for (const trigger of triggers) {
    if (trigger.kind === "input_tokens_above") {
      const normalized = normalizeStrictThreshold(trigger);
      if (normalized === null) return { kind: "unsupported", reason: "invalid_threshold" };
      strictThreshold =
        strictThreshold === null ? normalized : Math.max(strictThreshold, normalized);
      continue;
    }
    if (isPriorityTrigger(trigger)) {
      priority = true;
      continue;
    }
    if (isLongContextHeaderTrigger(trigger)) continue;
    if (trigger.kind === "header_matches") {
      return { kind: "unsupported", reason: "restricting_header" };
    }
    return { kind: "unsupported", reason: "unknown_trigger" };
  }

  if (strictThreshold === null) {
    // 只有长上下文 header、没有 tokens 阈值时无法换算为分层
    return priority ? { kind: "priority" } : { kind: "unsupported", reason: "no_billing_trigger" };
  }

  const tier = classifyThreshold(strictThreshold);
  if (tier) return priority ? { kind: "priority_tier", tier } : { kind: "tier", tier };
  // 自定义阈值档位写入 long_context_pricing_tiers;priority 轨道写入同阈值档位的 *_priority 字段
  return { kind: "custom_tier", thresholdTokens: strictThreshold, priority };
}

/**
 * 转换单个 provider 报价变体为内部价格字段集合。
 * 返回 null 表示该变体没有任何可识别的计费字段。
 */
export interface ConvertCptVariantOptions {
  /**
   * 把 >200K 轨道写成结构化档位(threshold_tokens 200000)而不是 *_above_200k_tokens 平铺字段。
   * 用于 gpt / gpt-pro 家族:计费侧对这些家族的 200K 平铺字段沿用历史规则(272K 才生效),
   * 平铺写法会让 200K~272K 之间的请求按基础价计费。同一变体另有 272K 平铺轨道时,
   * 200K 平铺字段按字面生效,不需要改写。
   */
  structured200kTier?: boolean;
  /** 价格表级默认币种(CPT 顶层 currency);charge 未声明币种时按它判断,缺省 USD */
  defaultCurrency?: string;
}

/** CPT 转换结果的来源标记:顶层价格镜像自默认 provider 变体(用于 provider 节点叠加规则) */
export const CPT_PRICE_TABLE_FORMAT = "cpt-v1";

/** charge 的实际币种:自身声明优先,否则价格表默认币种,再否则 USD */
function effectiveCurrency(charge: CptCharge, defaultCurrency: string | undefined): string {
  const own = typeof charge.currency === "string" ? charge.currency.trim() : "";
  const fallback = typeof defaultCurrency === "string" ? defaultCurrency.trim() : "";
  return (own || fallback || "USD").toUpperCase();
}

/** 计费侧对 200K 平铺字段沿用 272K 生效规则的模型家族(与 cost-calculation 一致) */
const FLAT_200K_AT_272K_FAMILIES = new Set(["gpt", "gpt-pro"]);

export function convertCptVariant(
  variant: CptPricingVariant,
  options: ConvertCptVariantOptions = {}
): Record<string, unknown> | null {
  const charges = isRecordLike(variant.charges) ? variant.charges : {};
  const tracks = Array.isArray(variant.tracks) ? variant.tracks : [];
  const defaultTrack = tracks.find((track) => classifyTrack(track).kind === "default");

  const node: Record<string, unknown> = {};
  let hasBillableField = false;

  // 非 USD 报价与内部 USD 计费不可比:按 charge 自身币种,否则价格表默认币种判断
  const skippedCurrencyCharges = new Set<string>();
  const isUsdCharge = (chargeKey: string, charge: CptCharge): boolean => {
    const currency = effectiveCurrency(charge, options.defaultCurrency);
    if (currency === "USD") return true;
    if (!skippedCurrencyCharges.has(chargeKey)) {
      skippedCurrencyCharges.add(chargeKey);
      logger.debug("[CptConvert] Skipped non-USD charge", {
        provider: variant.provider,
        charge: chargeKey,
        currency,
        reason: "non_usd_currency",
      });
    }
    return false;
  };

  const basePriceOf = (chargeKey: string): number | null => {
    const charge = charges[chargeKey];
    if (!charge) return null;
    // 分层/priority/自定义档位只换算 per-token 价格,与基础价同样要求 per_M_tokens 单位
    if (charge.unit !== "per_M_tokens") return null;
    // 与基础价循环同口径:非 USD 报价拒绝,负数价格拒绝
    if (!isUsdCharge(chargeKey, charge)) return null;
    const price = parseDecimal(charge.price);
    return price !== null && price >= 0 ? price : null;
  };

  // 基础价:base price x 默认轨道 factor(无默认轨道时 factor=1)
  for (const [chargeKey, charge] of Object.entries(charges)) {
    if (!charge || typeof charge !== "object") continue;
    // 非 USD 报价(charge 自身或价格表默认币种,如 CNY)与内部 USD 计费不可比,跳过该维度
    if (!isUsdCharge(chargeKey, charge)) continue;
    const target = chargeTarget(chargeKey, charge);
    const price = parseDecimal(charge.price);
    if (!target || price === null || price < 0) continue;

    const factor = defaultTrack ? trackFactorFor(defaultTrack, chargeKey) : 1;
    // 负 factor 会得到负价格(抵消其他计费项),拒绝该维度
    if (factor !== null && factor < 0) continue;
    const effective = price * (factor ?? 1);
    const value =
      target.kind === "per_token" ? roundPrecision(effective / MILLION) : roundPrecision(effective);
    node[target.field] = value;
    hasBillableField = true;
  }

  // web_search(per_k_calls)-> 每次查询成本,保持与旧格式 search_context_cost_per_query 兼容
  const webSearch = charges.web_search;
  if (webSearch?.unit === "per_k_calls" && isUsdCharge("web_search", webSearch)) {
    const price = parseDecimal(webSearch.price);
    if (price !== null && price >= 0) {
      const perQuery = roundPrecision(price / 1000);
      node.search_context_cost_per_query = {
        search_context_size_low: perQuery,
        search_context_size_medium: perQuery,
        search_context_size_high: perQuery,
      };
      hasBillableField = true;
    }
  }

  const fileSearch = charges.file_search_call ?? charges.file_search;
  if (fileSearch?.unit === "per_k_calls" && isUsdCharge("file_search", fileSearch)) {
    const price = parseDecimal(fileSearch.price);
    if (price !== null && price >= 0) {
      node.file_search_cost_per_1k_calls = roundPrecision(price);
    }
  }

  // 按阈值合并:同一阈值的普通轨道与 priority 轨道合并为一个档位;同一阈值的同类轨道
  // 重复出现时保留轨道顺序中的第一条(CPT 轨道顺序即优先级)
  const customTiers = new Map<number, Record<string, unknown>>();
  const seenTrackKeys = new Set<string>();

  // 只有标准(非 priority)272K 平铺轨道才让 200K 平铺字段按字面生效;计费侧普通请求
  // 不看 *_priority 字段,只有 priority 272K 轨道时 200K 平铺字段仍会推迟到 272K
  // 只算真正会写出平铺字段的轨道:factor 无效的 272K 轨道不产出字段,不能让 200K 平铺;
  // 同阈值重复轨道只有第一条生效,所以只看第一条标准 272K 轨道
  const first272kTrack = tracks.find((track) => {
    const classified = classifyTrack(track);
    return classified.kind === "tier" && classified.tier === "272k";
  });
  const has272kFlatTrack =
    first272kTrack !== undefined &&
    Object.keys(TIER_FIELD_BY_CHARGE).some((chargeKey) => {
      if (basePriceOf(chargeKey) === null) return false;
      const factor = trackFactorFor(first272kTrack, chargeKey);
      return factor !== null && factor >= 0;
    });
  const structured200k = options.structured200kTier === true && !has272kFlatTrack;

  // 分层/priority 轨道:base price x 轨道 factor
  for (const track of tracks) {
    let classified = classifyTrack(track);
    if (
      structured200k &&
      (classified.kind === "tier" || classified.kind === "priority_tier") &&
      classified.tier === "200k"
    ) {
      classified = {
        kind: "custom_tier",
        thresholdTokens: 200000,
        priority: classified.kind === "priority_tier",
      };
    }
    if (classified.kind === "default") continue;
    if (classified.kind === "unsupported") {
      logger.debug("[CptConvert] Skipped unsupported pricing track", {
        provider: variant.provider,
        track: isRecordLike(track) ? track.label : undefined,
        reason: classified.reason,
      });
      continue;
    }
    const dedupeKey = trackDedupeKey(classified);
    if (dedupeKey) {
      if (seenTrackKeys.has(dedupeKey)) {
        logger.debug("[CptConvert] Skipped duplicate pricing track", {
          provider: variant.provider,
          track: track.label,
          key: dedupeKey,
          reason: "duplicate_track",
        });
        continue;
      }
      seenTrackKeys.add(dedupeKey);
    }

    if (classified.kind === "custom_tier") {
      const { thresholdTokens, priority } = classified;
      // 普通轨道换算全部 token 维度(含图片 token);priority 轨道只换算有 priority 字段的维度
      const fieldByCharge: Record<string, string> = priority
        ? Object.fromEntries(
            Object.entries(PRIORITY_FIELD_BY_CHARGE).map(([chargeKey, fields]) => [
              chargeKey,
              fields.base,
            ])
          )
        : CUSTOM_TIER_FIELD_BY_CHARGE;
      const prices: Record<string, number> = {};
      for (const [chargeKey, field] of Object.entries(fieldByCharge)) {
        const basePrice = basePriceOf(chargeKey);
        if (basePrice === null) continue;
        const factor = trackFactorFor(track, chargeKey);
        if (factor === null || factor < 0) continue;
        prices[field] = roundPrecision((basePrice * factor) / MILLION);
      }
      if (Object.keys(prices).length > 0) {
        const tier = customTiers.get(thresholdTokens) ?? { threshold_tokens: thresholdTokens };
        Object.assign(tier, prices);
        customTiers.set(thresholdTokens, tier);
        hasBillableField = true;
      }
      continue;
    }

    if (classified.kind === "tier" || classified.kind === "priority_tier") {
      const isPriority = classified.kind === "priority_tier";
      if (!isPriority) {
        // 平铺字段没有图片 token 维度:图片溢价写成同阈值的结构化档位(只含图片价),
        // 计费侧同阈值档位补充平铺字段,文字仍按平铺价、图片按档位价
        const thresholdTokens = classified.tier === "200k" ? TIER_200K_STRICT : TIER_272K_STRICT;
        const imagePrices: Record<string, number> = {};
        for (const [chargeKey, field] of Object.entries(IMAGE_TOKEN_TIER_FIELD_BY_CHARGE)) {
          const basePrice = basePriceOf(chargeKey);
          if (basePrice === null) continue;
          const factor = trackFactorFor(track, chargeKey);
          if (factor === null || factor < 0) continue;
          imagePrices[field] = roundPrecision((basePrice * factor) / MILLION);
        }
        if (Object.keys(imagePrices).length > 0) {
          const tier = customTiers.get(thresholdTokens) ?? { threshold_tokens: thresholdTokens };
          Object.assign(tier, imagePrices);
          customTiers.set(thresholdTokens, tier);
          hasBillableField = true;
        }
      }
      for (const [chargeKey, fields] of Object.entries(TIER_FIELD_BY_CHARGE)) {
        const basePrice = basePriceOf(chargeKey);
        if (basePrice === null) continue;
        const factor = trackFactorFor(track, chargeKey);
        if (factor === null || factor < 0) continue;

        const field = isPriority
          ? classified.tier === "200k"
            ? PRIORITY_FIELD_BY_CHARGE[chargeKey]?.above200k
            : PRIORITY_FIELD_BY_CHARGE[chargeKey]?.above272k
          : classified.tier === "200k"
            ? fields.above200k
            : fields.above272k;
        if (!field) continue;

        node[field] = roundPrecision((basePrice * factor) / MILLION);
        hasBillableField = true;
      }
      continue;
    }

    // priority 服务档(不带 tokens 阈值)
    for (const [chargeKey, fields] of Object.entries(PRIORITY_FIELD_BY_CHARGE)) {
      const basePrice = basePriceOf(chargeKey);
      if (basePrice === null) continue;
      const factor = trackFactorFor(track, chargeKey);
      if (factor === null || factor < 0) continue;
      node[fields.base] = roundPrecision((basePrice * factor) / MILLION);
      hasBillableField = true;
    }
  }

  if (customTiers.size > 0) {
    node.long_context_pricing_tiers = [...customTiers.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, tier]) => tier);
  }

  if (!hasBillableField) return null;
  return node;
}

const CAPABILITY_FIELD_MAP: Record<string, string[]> = {
  assistant_prefill: ["supports_assistant_prefill"],
  computer_use: ["supports_computer_use"],
  function_calling: ["supports_function_calling", "supports_tool_choice"],
  pdf_input: ["supports_pdf_input"],
  prompt_caching: ["supports_prompt_caching"],
  reasoning: ["supports_reasoning"],
  structured_output: ["supports_response_schema"],
  vision: ["supports_vision"],
  audio_input: ["supports_audio_input"],
  audio_output: ["supports_audio_output"],
  video_input: ["supports_video_input"],
  web_search: ["supports_web_search"],
};

function modeOfModelType(modelType: string | null | undefined): string {
  if (!modelType) return "chat";
  switch (modelType) {
    case "chat":
      return "chat";
    case "completion":
      return "completion";
    case "responses":
      return "responses";
    case "image":
    case "image_generation":
      return "image_generation";
    default:
      return modelType;
  }
}

function variantPricingKey(variant: CptPricingVariant): string {
  const region = typeof variant.region === "string" && variant.region ? `@${variant.region}` : "";
  return `${variant.provider}${region}`;
}

function resolveVendorIcon(
  vendor: string,
  providers: Record<string, CptProviderInfo>
): VendorIconFileEntry | null {
  const provider = providers[vendor];
  if (provider?.icon) {
    return { file: provider.icon, mono: provider.icon_mono === true };
  }
  return iconFileForVendor(vendor);
}

const MAX_ALIASES_PER_MODEL = 64;

/**
 * 转换单个模型条目。返回 null 表示所有报价变体都无可计费字段。
 */
export function convertCptModelEntry(
  entry: CptModelEntry,
  providers: Record<string, CptProviderInfo>,
  options: { currency?: string } = {}
): ModelPriceData | null {
  const variants = Array.isArray(entry.pricing) ? entry.pricing : [];
  const pricingMap: Record<string, Record<string, unknown>> = {};
  const officialKeys: string[] = [];

  let defaultKey: string | null = null;
  let defaultNode: Record<string, unknown> | null = null;

  for (const variant of variants) {
    if (!variant || typeof variant.provider !== "string" || !variant.provider) continue;
    const converted = convertCptVariant(variant, {
      defaultCurrency: options.currency,
      structured200kTier:
        typeof entry.family === "string" && FLAT_200K_AT_272K_FAMILIES.has(entry.family),
    });
    if (!converted) continue;

    const key = variantPricingKey(variant);
    // provider 名来自外部数据:跳过会污染原型链的键
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const node: Record<string, unknown> = { ...converted };
    if (variant.official === true) {
      node.official = true;
    }
    if (typeof variant.provider_model_id === "string" && variant.provider_model_id) {
      node.provider_model_id = variant.provider_model_id;
    }
    pricingMap[key] = node;

    if (variant.official === true) {
      officialKeys.push(key);
      if (!defaultKey) {
        defaultKey = key;
        defaultNode = converted;
      }
    }
  }

  const pricingKeys = Object.keys(pricingMap);
  if (pricingKeys.length === 0) return null;

  if (!defaultKey) {
    defaultKey = pricingKeys[0];
    defaultNode = { ...pricingMap[defaultKey] };
    delete defaultNode.official;
    delete defaultNode.provider_model_id;
  }

  const vendorIcon = resolveVendorIcon(entry.vendor, providers);

  const priceData: ModelPriceData = {
    ...(defaultNode as Partial<ModelPriceData>),
    mode: modeOfModelType(entry.model_type) as ModelPriceData["mode"],
    display_name: entry.display_name || entry.model_name,
    vendor: entry.vendor,
    slug: entry.slug,
    providers: pricingKeys,
    pricing: pricingMap,
    official_pricing_provider: officialKeys[0] ?? null,
    price_table_format: CPT_PRICE_TABLE_FORMAT,
  };
  delete (priceData as Record<string, unknown>).official;
  delete (priceData as Record<string, unknown>).provider_model_id;

  if (vendorIcon) {
    priceData.vendor_icon = vendorIcon.file;
    if (vendorIcon.mono) priceData.vendor_icon_mono = true;
  }

  if (Array.isArray(entry.aliases) && entry.aliases.length > 0) {
    const aliases = normalizeAliases(entry);
    if (aliases.length > 0) {
      priceData.aliases = aliases;
    }
  }

  if (typeof entry.family === "string" && entry.family) {
    priceData.model_family = entry.family;
  }
  if (typeof entry.max_input_tokens === "number") {
    priceData.max_input_tokens = entry.max_input_tokens;
  }
  if (typeof entry.max_output_tokens === "number") {
    priceData.max_output_tokens = entry.max_output_tokens;
    priceData.max_tokens = entry.max_output_tokens;
  }
  if (entry.deprecated === true) {
    priceData.deprecated = true;
  }
  if (typeof entry.knowledge_cutoff === "string" && entry.knowledge_cutoff) {
    priceData.knowledge_cutoff = entry.knowledge_cutoff;
  }

  if (entry.modalities && typeof entry.modalities === "object") {
    const pickStrings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : [];
    const input = pickStrings(entry.modalities.input);
    const output = pickStrings(entry.modalities.output);
    if (input.length > 0 || output.length > 0) {
      priceData.modalities = { input, output };
    }
  }

  if (entry.capabilities && typeof entry.capabilities === "object") {
    for (const [capability, fields] of Object.entries(CAPABILITY_FIELD_MAP)) {
      if (entry.capabilities[capability] === true) {
        for (const field of fields) {
          (priceData as Record<string, unknown>)[field] = true;
        }
      }
    }
  }

  return priceData;
}

/** bare 模型名冲突时的择优:官方报价 > 非 other vendor > 报价变体多者 */
function preferEntry(a: CptModelEntry, b: CptModelEntry): CptModelEntry {
  const officialA = a.pricing?.some((variant) => variant?.official === true) ?? false;
  const officialB = b.pricing?.some((variant) => variant?.official === true) ?? false;
  if (officialA !== officialB) return officialA ? a : b;
  if ((a.vendor === "other") !== (b.vendor === "other")) return a.vendor === "other" ? b : a;
  return (b.pricing?.length ?? 0) > (a.pricing?.length ?? 0) ? b : a;
}

/**
 * 转换整张 CPT 价格表。
 * models 以 canonical bare model_name 为键(与内部 model_prices.model_name 对齐),
 * 并将每个模型的 aliases 展开为同价的独立模型键。
 */
/**
 * 先 trim 再去重:入库时模型名会 trim," model-b " 不能绕过冲突检测覆盖 "model-b"。
 */
function normalizeAliases(entry: CptModelEntry): string[] {
  if (!Array.isArray(entry.aliases)) return [];
  const canonicalName = entry.model_name.trim();
  return [
    ...new Set(
      entry.aliases
        .filter((alias): alias is string => typeof alias === "string")
        .map((alias) => alias.trim())
        .filter(
          (alias) =>
            alias &&
            alias !== canonicalName &&
            alias !== "__proto__" &&
            alias !== "constructor" &&
            alias !== "prototype"
        )
    ),
  ].slice(0, MAX_ALIASES_PER_MODEL);
}

/** 按次计费(per_k_calls)的搜索维度,与 convertCptVariant 的映射一致 */
const PER_K_CALL_CHARGE_KEYS = new Set(["web_search", "file_search_call", "file_search"]);

/** 转换器会写入价格字段的 charge(不看币种) */
function isSupportedCharge(chargeKey: string, charge: CptCharge): boolean {
  if (chargeTarget(chargeKey, charge)) return true;
  return charge.unit === "per_k_calls" && PER_K_CALL_CHARGE_KEYS.has(chargeKey);
}

function isOptionalOfType(value: unknown, type: "string" | "boolean"): boolean {
  return value === undefined || value === null || typeof value === type;
}

/** 触发条件字段类型:threshold 必须是有限数字,inclusive 必须是布尔,匹配字段必须是字符串 */
function isWellTypedTrigger(trigger: CptTrackTrigger): boolean {
  const raw = trigger as unknown as Record<string, unknown>;
  if (trigger.kind === "input_tokens_above") {
    if (typeof raw.threshold !== "number" || !Number.isFinite(raw.threshold)) return false;
  }
  return (
    isOptionalOfType(raw.inclusive, "boolean") &&
    isOptionalOfType(raw.field, "string") &&
    isOptionalOfType(raw.header, "string") &&
    isOptionalOfType(raw.pattern, "string")
  );
}

/**
 * 检查模型中会参与计费的报价是否有畸形数值:USD 计价的受支持 charge 价格不是合法非负
 * 十进制串,或会被应用的轨道(含默认轨道)factor / charge_factors 非法、触发条件字段类型错误。
 * 非 USD 报价与不支持的 charge 类型属于有意跳过,不在此检查。畸形时整模型转换失败,
 * 以免静默丢掉某个计费维度(例如只剩输入价、输出不计费)。
 */
export function findMalformedPricingValue(entry: CptModelEntry, currency?: string): boolean {
  const variants = Array.isArray(entry.pricing) ? entry.pricing : [];
  for (const variant of variants) {
    if (!isRecordLike(variant) || !isRecordLike(variant.charges)) continue;
    const supportedKeys: string[] = [];
    for (const [chargeKey, charge] of Object.entries(variant.charges)) {
      if (!isRecordLike(charge) || !isSupportedCharge(chargeKey, charge)) continue;
      if (effectiveCurrency(charge, currency) !== "USD") continue;
      if (!isNonNegativeDecimal(charge.price)) return true;
      supportedKeys.push(chargeKey);
    }
    if (supportedKeys.length === 0) continue;
    const tracks = Array.isArray(variant.tracks) ? variant.tracks : [];
    for (const track of tracks) {
      if (!isRecordLike(track) || !Array.isArray(track.triggers)) continue;
      if (track.triggers.some((trigger) => isRecordLike(trigger) && !isWellTypedTrigger(trigger))) {
        return true;
      }
      if (classifyTrack(track).kind === "unsupported") continue;
      if (!isNonNegativeDecimal(track.factor)) return true;
      const chargeFactors = isRecordLike(track.charge_factors) ? track.charge_factors : {};
      for (const chargeKey of supportedKeys) {
        const factor = chargeFactors[chargeKey];
        if (factor !== undefined && !isNonNegativeDecimal(factor)) return true;
      }
    }
  }
  return false;
}

/** 模型是否有转换器应当计费的报价(受支持的 USD charge) */
function hasSupportedUsdCharge(entry: CptModelEntry, currency?: string): boolean {
  const variants = Array.isArray(entry.pricing) ? entry.pricing : [];
  return variants.some(
    (variant) =>
      isRecordLike(variant) &&
      isRecordLike(variant.charges) &&
      Object.entries(variant.charges).some(
        ([chargeKey, charge]) =>
          isRecordLike(charge) &&
          isSupportedCharge(chargeKey, charge) &&
          effectiveCurrency(charge, currency) === "USD"
      )
  );
}

export function convertCptTable(table: CptTable): ConvertedCptTable {
  const entryByName = new Map<string, CptModelEntry>();
  for (const entry of table.models) {
    const name = entry.model_name.trim();
    if (!name) continue;
    const existing = entryByName.get(name);
    entryByName.set(name, existing ? preferEntry(existing, entry) : entry);
  }

  const models: Record<string, ModelPriceData> = Object.create(null);
  const vendorCounts = new Map<string, number>();
  const failedEntries = new Map<string, { aliases: () => string[]; reason: string }>();
  const aliasesOf = (entry: CptModelEntry) => () => normalizeAliases(entry);
  for (const [name, reason] of Object.entries(table.issues ?? {})) {
    const entry = entryByName.get(name);
    // 结构不完整的条目不在 models 里,别名由解析阶段单独保留
    const parsedAliases = table.issueAliases?.[name] ?? [];
    failedEntries.set(name, {
      aliases: entry ? aliasesOf(entry) : () => parsedAliases,
      reason,
    });
  }

  for (const [name, entry] of entryByName) {
    if (name === "__proto__" || name === "constructor" || name === "prototype") continue;
    // 解析阶段已发现畸形数据:报价不完整,不写入(保留数据库原记录)
    if (failedEntries.has(name)) continue;
    // 单个模型的畸形数据只跳过该模型,不中断整表转换
    let converted: ModelPriceData | null;
    try {
      if (findMalformedPricingValue(entry, table.currency)) {
        logger.warn("[CptConvert] Model has malformed pricing values", { model: name });
        failedEntries.set(name, { aliases: aliasesOf(entry), reason: "malformed_value" });
        continue;
      }
      converted = convertCptModelEntry(entry, table.providers, { currency: table.currency });
    } catch (error) {
      logger.warn("[CptConvert] Skipped malformed model entry", {
        model: name,
        error: error instanceof Error ? error.message : String(error),
      });
      failedEntries.set(name, { aliases: aliasesOf(entry), reason: "conversion_error" });
      continue;
    }
    if (!converted) {
      // 有应计费的 USD 报价却没转换出任何价格:不能当作“云端已下架”被清理
      let supported = false;
      try {
        supported = hasSupportedUsdCharge(entry, table.currency);
      } catch {
        supported = true;
      }
      if (supported)
        failedEntries.set(name, { aliases: aliasesOf(entry), reason: "malformed_value" });
      continue;
    }
    models[name] = converted;
    vendorCounts.set(entry.vendor, (vendorCounts.get(entry.vendor) ?? 0) + 1);
  }

  // 失败模型及其别名:同步时保留数据库原记录。canonical 成功模型优先于失败模型的别名
  const failures: Record<string, string> = Object.create(null);
  for (const [name, { aliases, reason }] of failedEntries) {
    const names = [name];
    try {
      names.push(...aliases());
    } catch {
      // 别名本身畸形时只保留 canonical 名
    }
    for (const failedName of names) {
      if (!models[failedName] && !(failedName in failures)) failures[failedName] = reason;
    }
  }

  // 别名展开为独立模型行:仅以别名出现的调用名也能精确命中计费。
  // canonical 名先全部落位,别名不覆盖已有键(canonical 优先,别名冲突先到先得);
  // vendors 统计保持按 canonical 模型计数。
  for (const name of Object.keys(models)) {
    const aliases = models[name].aliases;
    if (!aliases?.length) continue;
    for (const alias of aliases) {
      if (alias === "__proto__" || alias === "constructor" || alias === "prototype") continue;
      if (models[alias]) continue;
      // 转换失败的模型名及其别名保留数据库原记录,不能被其他模型的别名行覆盖
      if (alias in failures) continue;
      models[alias] = { ...models[name] };
    }
  }

  const vendors: CloudVendorSummary[] = Array.from(vendorCounts.entries())
    .map(([vendor, modelCount]) => {
      const icon = resolveVendorIcon(vendor, table.providers);
      return {
        vendor,
        name: table.providers[vendor]?.name ?? vendorDisplayName(vendor),
        ...(icon ? { icon: icon.file, iconMono: icon.mono === true } : {}),
        modelCount,
      };
    })
    .sort((a, b) => b.modelCount - a.modelCount || a.vendor.localeCompare(b.vendor));

  return {
    models,
    vendors,
    providers: table.providers,
    version: table.version,
    currency: table.currency,
    refreshedAt: table.refreshed_at,
    failures,
  };
}
