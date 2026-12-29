import { describe, expect, test } from "vitest";
import {
  collectModelPriceFieldEntries,
  findInvalidTopLevelBillingPrice,
  getEditableExtraPriceData,
  hasDynamicPricingFields,
  isPriceLikeFieldKey,
  stripNullPriceFields,
} from "@/lib/utils/model-price-fields";

describe("model-price-fields", () => {
  test("detects generic price-like keys", () => {
    expect(isPriceLikeFieldKey("input_cost_per_second")).toBe(true);
    expect(isPriceLikeFieldKey("file_search_cost_per_1k_calls")).toBe(true);
    expect(isPriceLikeFieldKey("display_name")).toBe(false);
  });

  test("collects supported, unsupported, and provider pricing entries", () => {
    const entries = collectModelPriceFieldEntries({
      mode: "chat",
      display_name: "Demo",
      input_cost_per_request: 0.25,
      input_cost_per_second: 0.5,
      supports_reasoning: true,
      long_context_pricing: {
        threshold_tokens: 128000,
        input_cost_per_token: 0.000005,
      },
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          file_search_cost_per_1k_calls: 2,
        },
      },
    });

    expect(entries.find((entry) => entry.path === "input_cost_per_request")?.kind).toBe(
      "supported"
    );
    expect(entries.find((entry) => entry.path === "input_cost_per_second")?.kind).toBe(
      "unsupported"
    );
    expect(entries.find((entry) => entry.path === "supports_reasoning")?.kind).toBe("display");
    expect(
      entries.find((entry) => entry.path === "pricing.openai.file_search_cost_per_1k_calls")?.kind
    ).toBe("unsupported");
    // 阶梯 / 分时字段由详情弹窗的动态定价区块单独展示
    expect(entries.some((entry) => entry.path.startsWith("long_context_pricing"))).toBe(false);
  });

  test("extracts editable extra price data by excluding managed fields", () => {
    const extra = getEditableExtraPriceData({
      mode: "chat",
      display_name: "Demo",
      input_cost_per_token: 0.000001,
      input_cost_per_request: 0.1,
      supports_reasoning: true,
      input_cost_per_second: 0.5,
      output_vector_size: 1024,
      long_context_pricing: { threshold_tokens: 128000, input_cost_per_token: 0.000005 },
      long_context_pricing_tiers: [{ threshold_tokens: 272000, input_multiplier: 2 }],
      time_based_pricing: [{ start: "00:30", end: "08:30", multiplier: 0.5 }],
    });

    expect(extra).toEqual({
      supports_reasoning: true,
      input_cost_per_second: 0.5,
      output_vector_size: 1024,
    });
  });

  test("strips dynamic pricing from provider nodes in editable extra data", () => {
    const extra = getEditableExtraPriceData({
      mode: "chat",
      pricing: {
        openai: {
          input_cost_per_token: 0.000002,
          long_context_pricing_tiers: [
            { threshold_tokens: 200000, input_cost_per_token: 0.000004 },
          ],
          time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
        },
        odd: null as never,
      },
    });
    expect(extra).toEqual({
      pricing: { openai: { input_cost_per_token: 0.000002 }, odd: null },
    });
    expect(getEditableExtraPriceData({ mode: "chat", pricing: [] as never })).toEqual({
      pricing: [],
    });
  });

  test("leaves dynamic pricing out of provider pricing entries", () => {
    const entries = collectModelPriceFieldEntries({
      mode: "chat",
      pricing: {
        alibaba: {
          input_cost_per_token: 0.000001,
          long_context_pricing: { threshold_tokens: 32000, input_multiplier: 2 },
          long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 3 }],
          time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
        },
      },
    });
    expect(entries.map((entry) => entry.path)).toEqual([
      "mode",
      "pricing.alibaba.input_cost_per_token",
    ]);
  });

  test("detects nodes with dynamic pricing fields", () => {
    expect(hasDynamicPricingFields({ long_context_pricing_tiers: [] })).toBe(true);
    expect(hasDynamicPricingFields({ time_based_pricing: [] })).toBe(true);
    expect(hasDynamicPricingFields({ input_cost_per_token: 1 })).toBe(false);
    expect(hasDynamicPricingFields(null)).toBe(false);
    expect(hasDynamicPricingFields([])).toBe(false);
  });

  test("finds the first invalid top-level billing price", () => {
    expect(findInvalidTopLevelBillingPrice({ input_cost_per_token: 0.000001 })).toBeNull();
    expect(
      findInvalidTopLevelBillingPrice({ input_cost_per_image: null, mode: "chat" })
    ).toBeNull();
    expect(findInvalidTopLevelBillingPrice({ input_cost_per_token: -1 })).toBe(
      "input_cost_per_token"
    );
    expect(findInvalidTopLevelBillingPrice({ output_cost_per_image: "0.04" })).toBe(
      "output_cost_per_image"
    );
    expect(
      findInvalidTopLevelBillingPrice({ cache_read_input_token_cost: Number.POSITIVE_INFINITY })
    ).toBe("cache_read_input_token_cost");
    // 未知字段不在校验范围内
    expect(findInvalidTopLevelBillingPrice({ custom_cost: -1 })).toBeNull();
  });

  test("treats price_table_format as metadata, not a price", () => {
    expect(isPriceLikeFieldKey("price_table_format")).toBe(false);
    expect(
      getEditableExtraPriceData({ mode: "chat", price_table_format: "cpt-v1", vendor: "openai" })
    ).toEqual({ vendor: "openai" });
  });

  test("drops null price fields but keeps other nulls", () => {
    expect(
      stripNullPriceFields({
        input_cost_per_token: 0.000001,
        input_cost_per_token_above_200k_tokens: null,
        official_pricing_provider: null,
        pricing: { openai: { output_cost_per_token: null, provider_model_id: null } },
        long_context_pricing_tiers: [{ threshold_tokens: 1000, input_cost_per_token: null }],
      })
    ).toEqual({
      input_cost_per_token: 0.000001,
      official_pricing_provider: null,
      pricing: { openai: { provider_model_id: null } },
      long_context_pricing_tiers: [{ threshold_tokens: 1000 }],
    });
    expect(
      getEditableExtraPriceData({ mode: "chat", input_cost_per_token_above_200k_tokens: null })
    ).toEqual({});
  });
});
