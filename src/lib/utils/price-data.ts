import type { ModelPriceData } from "@/types/model-price";
import { collectAdditionalPriceLikeNumbers } from "./model-price-fields";

function hasValidNumericPrice(values: unknown[]): boolean {
  return values.some((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
}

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

function collectTierCosts(priceData: ModelPriceData): unknown[] {
  const tiers = priceData.long_context_pricing_tiers;
  if (!Array.isArray(tiers)) return [];
  // 只认显式单价；倍率需要基础价才有意义，不能单独让价格数据“看起来有效”
  return tiers.flatMap((tier) =>
    tier && typeof tier === "object" && !Array.isArray(tier)
      ? TIER_EXPLICIT_COST_KEYS.map((key) => (tier as unknown as Record<string, unknown>)[key])
      : []
  );
}

function collectNumericCosts(priceData: ModelPriceData): unknown[] {
  const longContextPricing = priceData.long_context_pricing;
  return [
    ...collectTierCosts(priceData),
    priceData.input_cost_per_token,
    priceData.output_cost_per_token,
    priceData.input_cost_per_request,
    priceData.cache_creation_input_token_cost,
    priceData.cache_creation_input_token_cost_above_1hr,
    priceData.cache_read_input_token_cost,
    priceData.input_cost_per_token_above_200k_tokens,
    priceData.output_cost_per_token_above_200k_tokens,
    priceData.cache_creation_input_token_cost_above_200k_tokens,
    priceData.cache_read_input_token_cost_above_200k_tokens,
    priceData.cache_creation_input_token_cost_above_1hr_above_200k_tokens,
    priceData.input_cost_per_token_above_200k_tokens_priority,
    priceData.output_cost_per_token_above_200k_tokens_priority,
    priceData.cache_read_input_token_cost_above_200k_tokens_priority,
    priceData.input_cost_per_token_above_272k_tokens,
    priceData.output_cost_per_token_above_272k_tokens,
    priceData.cache_creation_input_token_cost_above_272k_tokens,
    priceData.cache_read_input_token_cost_above_272k_tokens,
    priceData.cache_creation_input_token_cost_above_1hr_above_272k_tokens,
    priceData.input_cost_per_token_above_272k_tokens_priority,
    priceData.output_cost_per_token_above_272k_tokens_priority,
    priceData.cache_read_input_token_cost_above_272k_tokens_priority,
    priceData.input_cost_per_token_priority,
    priceData.output_cost_per_token_priority,
    priceData.cache_read_input_token_cost_priority,
    priceData.output_cost_per_image,
    // 旧版单档位只认显式单价；倍率离开基础价没有意义
    ...(longContextPricing && typeof longContextPricing === "object"
      ? TIER_EXPLICIT_COST_KEYS.map(
          (key) => (longContextPricing as unknown as Record<string, unknown>)[key]
        )
      : []),
  ];
}

/**
 * 判断价格数据是否包含至少一个可用于计费的价格字段。
 * 避免把数据库中的 `{}` 或仅包含元信息的记录当成有效价格。
 */
export function hasValidPriceData(priceData: ModelPriceData): boolean {
  if (
    hasValidNumericPrice([
      ...collectNumericCosts(priceData),
      ...collectAdditionalPriceLikeNumbers(priceData),
    ])
  ) {
    return true;
  }

  const pricing = priceData.pricing;
  if (pricing && typeof pricing === "object" && !Array.isArray(pricing)) {
    for (const value of Object.values(pricing)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        // 节点内的阶梯 / 分时同样只认显式单价（倍率不算）
        if (
          hasValidNumericPrice(Object.values(value)) ||
          hasValidPriceData({ ...(value as ModelPriceData), pricing: undefined })
        ) {
          return true;
        }
      }
    }
  }

  const searchCosts = priceData.search_context_cost_per_query;
  if (searchCosts) {
    const searchCostFields = [
      searchCosts.search_context_size_high,
      searchCosts.search_context_size_low,
      searchCosts.search_context_size_medium,
    ];
    return hasValidNumericPrice(searchCostFields);
  }

  return false;
}
