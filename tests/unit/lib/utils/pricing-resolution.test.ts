import { describe, expect, test } from "vitest";
import type { ModelPrice } from "@/types/model-price";
import {
  overlayProviderPricingNode,
  resolvePricingForModelRecords,
} from "@/lib/utils/pricing-resolution";

function makeRecord(
  modelName: string,
  priceData: ModelPrice["priceData"],
  source: ModelPrice["source"] = "litellm"
): ModelPrice {
  const now = new Date("2026-03-06T00:00:00.000Z");
  return {
    id: Math.floor(Math.random() * 100000),
    modelName,
    priceData,
    source,
    createdAt: now,
    updatedAt: now,
  };
}

describe("resolvePricingForModelRecords", () => {
  test("falls back from chatgpt to openai pricing for gpt-5.5 alias models", () => {
    const aliasRecord = makeRecord("gpt-5.5", {
      mode: "responses",
      model_family: "gpt",
      litellm_provider: "chatgpt",
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          cache_read_input_token_cost: 2.5e-7,
        },
        openrouter: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          cache_read_input_token_cost: 2.5e-7,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 1,
        name: "ChatGPT",
        url: "https://chatgpt.com/backend-api/codex",
      } as never,
      primaryModelName: "gpt-5.5",
      fallbackModelName: null,
      primaryRecord: aliasRecord,
      fallbackRecord: null,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.resolvedPricingProviderKey).toBe("openai");
    expect(resolved?.source).toBe("official_fallback");
    expect(resolved?.priceData.input_cost_per_token).toBe(0.0000025);
  });

  test("skips a provider node without its own billable price", () => {
    const record = makeRecord(
      "gpt-x",
      {
        mode: "responses",
        price_table_format: "cpt-v1",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000004,
        pricing: {
          chatgpt: {
            long_context_pricing_tiers: [{ threshold_tokens: 1000, input_multiplier: 2 }],
          },
          openai: { input_cost_per_token: 0.000002, output_cost_per_token: 0.000008 },
        },
      },
      "cloud"
    );

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 1,
        name: "ChatGPT",
        url: "https://chatgpt.com/backend-api/codex",
      } as never,
      primaryModelName: "gpt-x",
      fallbackModelName: null,
      primaryRecord: record,
      fallbackRecord: null,
    });

    expect(resolved?.resolvedPricingProviderKey).toBe("openai");
    expect(resolved?.priceData.input_cost_per_token).toBe(0.000002);
  });

  test("falls back from redirected date model to alias model for provider-specific pricing", () => {
    const datedRecord = makeRecord("gpt-5.5-2026-06-02", {
      mode: "responses",
      model_family: "gpt",
      litellm_provider: "openai",
      input_cost_per_token: 0.0000025,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 2.5e-7,
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          cache_read_input_token_cost: 2.5e-7,
        },
      },
    });

    const aliasRecord = makeRecord("gpt-5.5", {
      mode: "responses",
      model_family: "gpt",
      litellm_provider: "chatgpt",
      pricing: {
        openrouter: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          cache_read_input_token_cost: 2.5e-7,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 2,
        name: "OpenRouter",
        url: "https://openrouter.ai/api/v1",
      } as never,
      primaryModelName: "gpt-5.5-2026-06-02",
      fallbackModelName: "gpt-5.5",
      primaryRecord: datedRecord,
      fallbackRecord: aliasRecord,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.resolvedModelName).toBe("gpt-5.5");
    expect(resolved?.resolvedPricingProviderKey).toBe("openrouter");
    expect(resolved?.source).toBe("cloud_model_fallback");
  });

  test("prefers local manual prices over cloud multi-provider pricing", () => {
    const manualRecord = makeRecord(
      "gpt-5.5",
      {
        mode: "responses",
        input_cost_per_token: 0.0000099,
        output_cost_per_token: 0.0000199,
        selected_pricing_provider: "manual-custom",
      },
      "manual"
    );

    const cloudRecord = makeRecord("gpt-5.5", {
      mode: "responses",
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 1,
        name: "ChatGPT",
        url: "https://chatgpt.com/backend-api/codex",
      } as never,
      primaryModelName: "gpt-5.5",
      fallbackModelName: null,
      primaryRecord: manualRecord,
      fallbackRecord: cloudRecord,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.source).toBe("local_manual");
    expect(resolved?.priceData.input_cost_per_token).toBe(0.0000099);
    expect(resolved?.resolvedPricingProviderKey).toBe("manual-custom");
  });

  test("official anthropic fallback clears stale long-context fields from unrelated provider top-level data", () => {
    const cloudRecord = makeRecord("claude-sonnet-4-6", {
      mode: "chat",
      model_family: "claude-sonnet",
      litellm_provider: "bedrock_converse",
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      input_cost_per_token_above_200k_tokens: 0.000006,
      output_cost_per_token_above_200k_tokens: 0.0000225,
      pricing: {
        anthropic: {
          input_cost_per_token: 0.000003,
          output_cost_per_token: 0.000015,
        },
        openrouter: {
          input_cost_per_token: 0.000003,
          output_cost_per_token: 0.000015,
          input_cost_per_token_above_200k_tokens: 0.000006,
          output_cost_per_token_above_200k_tokens: 0.0000225,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: null,
      primaryModelName: "claude-sonnet-4-6",
      fallbackModelName: null,
      primaryRecord: cloudRecord,
      fallbackRecord: null,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.source).toBe("official_fallback");
    expect(resolved?.resolvedPricingProviderKey).toBe("anthropic");
    expect(resolved?.priceData.input_cost_per_token).toBe(0.000003);
    expect(resolved?.priceData.input_cost_per_token_above_200k_tokens).toBeUndefined();
    expect(resolved?.priceData.output_cost_per_token_above_200k_tokens).toBeUndefined();
  });

  test("provider merge keeps shared top-level request fees and long_context_pricing", () => {
    const cloudRecord = makeRecord("gpt-5.5", {
      mode: "responses",
      model_family: "gpt",
      litellm_provider: "azure",
      input_cost_per_request: 0.123,
      long_context_pricing: {
        threshold_tokens: 272000,
        input_cost_per_token: 0.000005,
      },
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
        },
        azure: {
          input_cost_per_token: 0.0000027,
          output_cost_per_token: 0.000016,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 4,
        name: "OpenAI",
        url: "https://api.openai.com/v1/responses",
      } as never,
      primaryModelName: "gpt-5.5",
      fallbackModelName: null,
      primaryRecord: cloudRecord,
      fallbackRecord: null,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.resolvedPricingProviderKey).toBe("openai");
    expect(resolved?.priceData.input_cost_per_request).toBe(0.123);
    expect(resolved?.priceData.long_context_pricing).toEqual({
      threshold_tokens: 272000,
      input_cost_per_token: 0.000005,
    });
  });

  test("provider merge drops default-provider fees copied into a CPT-converted record", () => {
    const cloudRecord = makeRecord("gpt-5.5", {
      mode: "responses",
      model_family: "gpt",
      litellm_provider: "azure",
      price_table_format: "cpt-v1",
      input_cost_per_request: 0.123,
      search_context_cost_per_query: { search_context_size_low: 0.01 },
      file_search_cost_per_1k_calls: 2.5,
      long_context_pricing: {
        threshold_tokens: 272000,
        input_cost_per_token: 0.000005,
      },
      pricing: {
        openai: {
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          file_search_cost_per_1k_calls: 3,
        },
        azure: {
          input_cost_per_token: 0.0000027,
          output_cost_per_token: 0.000016,
          input_cost_per_request: 0.123,
        },
      },
    });

    const resolved = resolvePricingForModelRecords({
      provider: {
        id: 4,
        name: "OpenAI",
        url: "https://api.openai.com/v1/responses",
      } as never,
      primaryModelName: "gpt-5.5",
      fallbackModelName: null,
      primaryRecord: cloudRecord,
      fallbackRecord: null,
    });

    expect(resolved?.resolvedPricingProviderKey).toBe("openai");
    expect(resolved?.priceData.input_cost_per_request).toBeUndefined();
    expect(resolved?.priceData.search_context_cost_per_query).toBeUndefined();
    // 节点自带的费用以节点为准
    expect(resolved?.priceData.file_search_cost_per_1k_calls).toBe(3);
    expect(resolved?.priceData.long_context_pricing).toEqual({
      threshold_tokens: 272000,
      input_cost_per_token: 0.000005,
    });
  });

  test("provider merge drops the default provider's tiers and keeps the node's own", () => {
    const cloudRecord = makeRecord("qwen-max", {
      mode: "chat",
      litellm_provider: "alibaba",
      input_cost_per_token: 0.000001,
      input_cost_per_token_above_200k_tokens: 0.000002,
      long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 2 }],
      pricing: {
        alibaba: {
          input_cost_per_token: 0.000001,
          long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 2 }],
        },
        openrouter: { input_cost_per_token: 0.0000012 },
        together: {
          input_cost_per_token: 0.0000011,
          long_context_pricing_tiers: [{ threshold_tokens: 64000, input_multiplier: 3 }],
        },
      },
    });

    const viaOpenRouter = resolvePricingForModelRecords({
      provider: { id: 5, name: "OpenRouter", url: "https://openrouter.ai/api/v1" } as never,
      primaryModelName: "qwen-max",
      fallbackModelName: null,
      primaryRecord: cloudRecord,
      fallbackRecord: null,
    });
    expect(viaOpenRouter?.resolvedPricingProviderKey).toBe("openrouter");
    expect(viaOpenRouter?.priceData.long_context_pricing_tiers).toBeUndefined();
    expect(viaOpenRouter?.priceData.input_cost_per_token_above_200k_tokens).toBeUndefined();

    const viaNode = overlayProviderPricingNode(
      cloudRecord.priceData,
      (cloudRecord.priceData.pricing as Record<string, Record<string, unknown>>).together
    );
    expect(viaNode.long_context_pricing_tiers).toEqual([
      { threshold_tokens: 64000, input_multiplier: 3 },
    ]);
    expect(viaNode.input_cost_per_token).toBe(0.0000011);
  });
});
