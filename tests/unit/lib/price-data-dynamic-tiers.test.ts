import { describe, expect, test } from "vitest";
import { hasValidPriceData } from "@/lib/utils/price-data";

describe("hasValidPriceData with long_context_pricing_tiers", () => {
  test("an explicit tier price counts as valid pricing", () => {
    expect(
      hasValidPriceData({
        mode: "chat",
        long_context_pricing_tiers: [{ threshold_tokens: 32000, input_cost_per_token: 0.000002 }],
      })
    ).toBe(true);
  });

  test("multiplier-only tiers or stray numeric fields do not", () => {
    expect(
      hasValidPriceData({
        mode: "chat",
        long_context_pricing_tiers: [
          { threshold_tokens: 32000, input_multiplier: 2 },
          { threshold_tokens: 64000, foo: 1 } as never,
          null as never,
        ],
      })
    ).toBe(false);
  });

  test("legacy single tier: multipliers do not count, explicit prices do", () => {
    expect(
      hasValidPriceData({
        mode: "chat",
        long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 },
      })
    ).toBe(false);
    expect(
      hasValidPriceData({
        mode: "chat",
        long_context_pricing: { threshold_tokens: 200000, input_cost_per_token_priority: 0.1 },
      })
    ).toBe(true);
  });

  test("provider nodes: direct prices or explicit tier prices count, multipliers do not", () => {
    expect(
      hasValidPriceData({ mode: "chat", pricing: { openai: { input_cost_per_token: 0.000001 } } })
    ).toBe(true);
    expect(
      hasValidPriceData({
        mode: "chat",
        pricing: {
          openai: {
            long_context_pricing_tiers: [
              { threshold_tokens: 32000, input_cost_per_token: 0.000002 },
            ],
          },
        } as never,
      })
    ).toBe(true);
    expect(
      hasValidPriceData({
        mode: "chat",
        pricing: {
          custom: { long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 } },
          broken: null,
          list: [],
        } as never,
      })
    ).toBe(false);
  });

  test("search context costs count only with a numeric size price", () => {
    expect(
      hasValidPriceData({
        mode: "chat",
        search_context_cost_per_query: { search_context_size_low: 0.01 },
      })
    ).toBe(true);
    expect(hasValidPriceData({ mode: "chat", search_context_cost_per_query: {} as never })).toBe(
      false
    );
  });
});

describe("hasValidPriceData with an image-only legacy long_context_pricing", () => {
  test("an explicit image-token price in long_context_pricing counts", () => {
    expect(
      hasValidPriceData({
        mode: "chat",
        long_context_pricing: { threshold_tokens: 64000, input_cost_per_image_token: 0.00001 },
      })
    ).toBe(true);
  });
});
