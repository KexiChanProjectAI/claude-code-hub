import type { ModelPriceData } from "@/types/model-price";

export type ModelPriceFieldKind = "supported" | "unsupported" | "display";
export type ModelPriceFieldSource = "top_level" | "provider_pricing";

export interface ModelPriceFieldEntry {
  key: string;
  label: string;
  path: string;
  value: unknown;
  kind: ModelPriceFieldKind;
  source: ModelPriceFieldSource;
  providerKey?: string;
  isCore: boolean;
}

const SUPPORTED_TOP_LEVEL_BILLING_KEYS = new Set([
  "input_cost_per_token",
  "output_cost_per_token",
  "input_cost_per_request",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "cache_read_input_token_cost",
  "input_cost_per_token_above_200k_tokens",
  "output_cost_per_token_above_200k_tokens",
  "cache_creation_input_token_cost_above_200k_tokens",
  "cache_read_input_token_cost_above_200k_tokens",
  "cache_creation_input_token_cost_above_1hr_above_200k_tokens",
  "input_cost_per_token_above_200k_tokens_priority",
  "output_cost_per_token_above_200k_tokens_priority",
  "cache_read_input_token_cost_above_200k_tokens_priority",
  "input_cost_per_token_above_272k_tokens",
  "output_cost_per_token_above_272k_tokens",
  "cache_creation_input_token_cost_above_272k_tokens",
  "cache_read_input_token_cost_above_272k_tokens",
  "cache_creation_input_token_cost_above_1hr_above_272k_tokens",
  "input_cost_per_token_above_272k_tokens_priority",
  "output_cost_per_token_above_272k_tokens_priority",
  "cache_read_input_token_cost_above_272k_tokens_priority",
  "input_cost_per_token_priority",
  "output_cost_per_token_priority",
  "cache_read_input_token_cost_priority",
  "output_cost_per_image",
  "input_cost_per_image",
  "output_cost_per_image_token",
  "input_cost_per_image_token",
]);

/**
 * 返回第一个取值非法的顶层计费字段名（存在但不是有限非负数），全部合法时返回 null。
 * null 视为未配置。手动保存与批量导入共用，避免负价格抵消其他计费项。
 */
export function findInvalidTopLevelBillingPrice(priceData: Record<string, unknown>): string | null {
  for (const key of SUPPORTED_TOP_LEVEL_BILLING_KEYS) {
    const value = priceData[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return key;
  }
  return null;
}

/**
 * 去掉值为 null 的价格类字段（null 表示“未配置”，例如导入的 LiteLLM 记录）。
 * 批量导入、编辑器预填与手动保存共用，使导入后的记录能原样再保存。
 * 递归处理对象与数组里的对象，不删除数组元素本身；非价格字段的 null 保留。
 */
export function stripNullPriceFields<T>(value: T, path = ""): T {
  if (Array.isArray(value)) {
    return value.map((item, index) => stripNullPriceFields(item, `${path}[${index}]`)) as T;
  }
  if (!isPlainObject(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    const nestedPath = path ? `${path}.${key}` : key;
    if (nested === null && isPriceLikeFieldPath(nestedPath)) continue;
    result[key] = stripNullPriceFields(nested, nestedPath);
  }
  return result as T;
}

const SUPPORTED_LONG_CONTEXT_KEYS = new Set([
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
]);

const CORE_TOP_LEVEL_FIELDS = new Set([
  "mode",
  "display_name",
  "litellm_provider",
  "selected_pricing_provider",
  "selected_pricing_source_model",
  "selected_pricing_resolution",
  "max_input_tokens",
  "max_output_tokens",
  "max_tokens",
  "output_vector_size",
  ...SUPPORTED_TOP_LEVEL_BILLING_KEYS,
]);

/** 由价格编辑抽屉的阶梯 / 分时编辑器单独管理、在详情中单独展示的字段 */
export const DYNAMIC_PRICING_FIELDS = new Set([
  "long_context_pricing",
  "long_context_pricing_tiers",
  "time_based_pricing",
]);

const NON_EDITABLE_MANAGED_FIELDS = new Set([
  ...DYNAMIC_PRICING_FIELDS,
  // CPT 来源标记：编辑/保存为手动价格后不再是镜像默认 provider 的云端记录，预填时去掉
  "price_table_format",
  "mode",
  "display_name",
  "litellm_provider",
  "supports_prompt_caching",
  "input_cost_per_token",
  "output_cost_per_token",
  "output_cost_per_image",
  "input_cost_per_request",
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
]);

const LABEL_OVERRIDES: Record<string, string> = {
  display_name: "Display name",
  litellm_provider: "LiteLLM provider",
  selected_pricing_provider: "Selected pricing provider",
  selected_pricing_source_model: "Selected source model",
  selected_pricing_resolution: "Selected resolution",
  max_input_tokens: "Max input tokens",
  max_output_tokens: "Max output tokens",
  max_tokens: "Max tokens",
  output_vector_size: "Output vector size",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function humanizeKey(key: string): string {
  if (LABEL_OVERRIDES[key]) {
    return LABEL_OVERRIDES[key];
  }

  return key.replace(/_/g, " ").replace(/\b([a-z])/g, (match) => match.toUpperCase());
}

/**
 * 名字像价格、实际是元数据（非数值）的字段：不参与数值转换，也不归为价格字段。
 * price_table_format 是 CPT 转换记录的来源标记（"cpt-v1"）。
 */
const NON_BILLING_METADATA_KEYS = new Set(["price_table_format"]);

export function isPriceLikeFieldKey(key: string): boolean {
  if (NON_BILLING_METADATA_KEYS.has(key)) return false;
  return /(cost|price|rate|multiplier|per_|second|session|query|page|pixel|character|dbu)/i.test(
    key
  );
}

export function isPriceLikeFieldPath(path: string): boolean {
  return path.split(".").some((segment) => isPriceLikeFieldKey(segment));
}

function classifyField(path: string, key: string): ModelPriceFieldKind {
  if (
    SUPPORTED_TOP_LEVEL_BILLING_KEYS.has(key) ||
    (path.startsWith("long_context_pricing.") && SUPPORTED_LONG_CONTEXT_KEYS.has(key))
  ) {
    return "supported";
  }

  if (isPriceLikeFieldPath(path) || isPriceLikeFieldKey(key)) {
    return "unsupported";
  }

  return "display";
}

function isCoreField(
  path: string,
  key: string,
  kind: ModelPriceFieldKind,
  source: ModelPriceFieldSource
) {
  if (source === "provider_pricing") {
    return false;
  }

  if (kind === "supported") {
    return true;
  }

  return CORE_TOP_LEVEL_FIELDS.has(key) || path.startsWith("long_context_pricing.");
}

function pushEntries(
  entries: ModelPriceFieldEntry[],
  node: Record<string, unknown>,
  pathPrefix: string,
  source: ModelPriceFieldSource,
  providerKey?: string
) {
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) {
      continue;
    }

    const path = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (isPlainObject(value)) {
      pushEntries(entries, value, path, source, providerKey);
      continue;
    }

    entries.push({
      key,
      label: humanizeKey(key),
      path,
      value,
      kind: classifyField(path, key),
      source,
      providerKey,
      isCore: isCoreField(path, key, classifyField(path, key), source),
    });
  }
}

function withoutDynamicPricingFields(node: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(node).filter(([key]) => !DYNAMIC_PRICING_FIELDS.has(key))
  );
}

/** 价格节点是否带有动态定价字段（阶梯或分时） */
export function hasDynamicPricingFields(node: unknown): boolean {
  return isPlainObject(node) && [...DYNAMIC_PRICING_FIELDS].some((key) => node[key] != null);
}

export function collectModelPriceFieldEntries(priceData: ModelPriceData): ModelPriceFieldEntry[] {
  const entries: ModelPriceFieldEntry[] = [];
  const { pricing, ...rest } = priceData;
  const topLevel = withoutDynamicPricingFields(rest);

  pushEntries(entries, topLevel, "", "top_level");

  if (isPlainObject(pricing)) {
    for (const [providerKey, providerPricing] of Object.entries(pricing)) {
      if (!isPlainObject(providerPricing)) {
        continue;
      }
      // 供应商节点里的阶梯 / 分时与顶层一样由动态定价摘要单独展示，不作为原始 JSON 字段
      pushEntries(
        entries,
        withoutDynamicPricingFields(providerPricing),
        `pricing.${providerKey}`,
        "provider_pricing",
        providerKey
      );
    }
  }

  return entries;
}

function collectDynamicPriceLikeNumbers(node: unknown, path = ""): number[] {
  if (typeof node === "number") {
    if (path && isPriceLikeFieldPath(path) && Number.isFinite(node) && node >= 0) {
      return [node];
    }
    return [];
  }

  if (Array.isArray(node) || !isPlainObject(node)) {
    return [];
  }

  const result: number[] = [];
  for (const [key, value] of Object.entries(node)) {
    // 阶梯 / 分时字段（顶层或 provider 节点内）由 hasValidPriceData 按显式单价单独判断
    if (DYNAMIC_PRICING_FIELDS.has(key)) continue;
    const nextPath = path ? `${path}.${key}` : key;
    result.push(...collectDynamicPriceLikeNumbers(value, nextPath));
  }
  return result;
}

export function collectAdditionalPriceLikeNumbers(priceData: ModelPriceData): number[] {
  // 倍率不能让价格“看起来有效”；动态定价字段在遍历时跳过
  return collectDynamicPriceLikeNumbers(priceData);
}

export function getEditableExtraPriceData(priceData: ModelPriceData): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(stripNullPriceFields(priceData))) {
    if (NON_EDITABLE_MANAGED_FIELDS.has(key) || value === undefined) {
      continue;
    }
    result[key] = key === "pricing" ? withoutProviderDynamicPricing(value) : value;
  }

  return result;
}

/**
 * 手动价格不会选择 provider 节点，节点内的阶梯 / 分时规则永远不生效（保存时也会被拒绝）。
 * 从云端或 CPT 数据预填 / 编辑时去掉这些字段，避免未改动的保存被拒。
 */
function withoutProviderDynamicPricing(pricing: unknown): unknown {
  if (!isPlainObject(pricing)) return pricing;
  return Object.fromEntries(
    Object.entries(pricing).map(([providerKey, node]) => [
      providerKey,
      isPlainObject(node) ? withoutDynamicPricingFields(node) : node,
    ])
  );
}
