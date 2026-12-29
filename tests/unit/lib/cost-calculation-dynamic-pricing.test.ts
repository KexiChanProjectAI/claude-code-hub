import { describe, expect, test } from "vitest";
import {
  calculateRequestCost,
  calculateRequestCostBreakdown,
  getLongContextTriggerInputTokens,
  getZeroCostEvidence,
  matchFlatLongContextThreshold,
  matchLongContextPricing,
  resolveCrossedSessionTiers,
  resolveLongContextPricingTiers,
  resolveSessionTierToPersist,
} from "@/lib/utils/cost-calculation";
import { matchTimeBasedPricing } from "@/lib/utils/dynamic-pricing";
import type { ModelPriceData } from "@/types/model-price";

const BASE: ModelPriceData = {
  mode: "chat",
  input_cost_per_token: 0.000001, // $1/M
  output_cost_per_token: 0.000004, // $4/M
  cache_read_input_token_cost: 0.0000001,
  cache_creation_input_token_cost: 0.00000125,
};

const TIERED: ModelPriceData = {
  ...BASE,
  long_context_pricing_tiers: [
    { threshold_tokens: 128000, input_cost_per_token: 0.000002, output_cost_per_token: 0.000008 },
    { threshold_tokens: 32000, input_multiplier: 1.5, output_multiplier: 1.5 },
    {
      threshold_tokens: 512000,
      scope: "session",
      input_cost_per_token: 0.000004,
      output_cost_per_token: 0.000016,
    },
  ],
};

describe("resolveLongContextPricingTiers", () => {
  test("merges the legacy single tier with the tier list, sorted and deduplicated", () => {
    const tiers = resolveLongContextPricingTiers({
      ...TIERED,
      long_context_pricing: { threshold_tokens: 128000, input_multiplier: 3 },
    });
    expect(tiers.map((tier) => tier.thresholdTokens)).toEqual([32000, 128000, 512000]);
    // 阈值重复时 long_context_pricing 优先
    expect(tiers[1].inputCostPerToken).toBeCloseTo(0.000003, 12);
    expect(tiers[2].scope).toBe("session");
  });

  test("ignores malformed entries", () => {
    const tiers = resolveLongContextPricingTiers({
      ...BASE,
      long_context_pricing_tiers: [
        null as never,
        [] as never,
        { threshold_tokens: -1, input_multiplier: 2 },
        { threshold_tokens: 1000 },
        { threshold_tokens: 2000, input_multiplier: 2 },
      ],
    });
    expect(tiers.map((tier) => tier.thresholdTokens)).toEqual([2000]);
  });
});

describe("matchLongContextPricing (whole-request cliff)", () => {
  test("returns null at or below the lowest threshold", () => {
    expect(matchLongContextPricing({ input_tokens: 32000 }, TIERED)).toBeNull();
    expect(matchLongContextPricing({ input_tokens: 100 }, BASE)).toBeNull();
  });

  test("picks the highest exceeded tier, counting cache tokens", () => {
    const match = matchLongContextPricing(
      { input_tokens: 1000, cache_read_input_tokens: 100000, cache_creation_input_tokens: 30000 },
      TIERED
    );
    expect(match?.thresholdTokens).toBe(128000);
    expect(match?.observedInputTokens).toBe(131000);
    expect(match?.sticky).toBe(false);
  });

  test("keeps a higher session tier recorded for the session", () => {
    const match = matchLongContextPricing({ input_tokens: 40000 }, TIERED, {
      sessionStickyThresholdTokens: 512000,
    });
    expect(match?.thresholdTokens).toBe(512000);
    expect(match?.sticky).toBe(true);
  });

  test("applies the sticky tier even when the request is below every threshold", () => {
    const match = matchLongContextPricing({ input_tokens: 10 }, TIERED, {
      sessionStickyThresholdTokens: 512000,
    });
    expect(match?.thresholdTokens).toBe(512000);
  });

  test("ignores a sticky threshold that is not a current session tier or is lower", () => {
    expect(
      matchLongContextPricing({ input_tokens: 40000 }, TIERED, {
        sessionStickyThresholdTokens: 128000,
      })?.thresholdTokens
    ).toBe(32000);
    const higher = matchLongContextPricing({ input_tokens: 600000 }, TIERED, {
      sessionStickyThresholdTokens: 512000,
    });
    expect(higher?.sticky).toBe(false);
  });
});

describe("calculateRequestCost with tiers and time windows", () => {
  const usage = { input_tokens: 200000, output_tokens: 10000 };

  test("bills the whole request at the matched tier", () => {
    const longContextPricing = matchLongContextPricing(usage, TIERED)?.pricing ?? null;
    const cost = calculateRequestCost(usage, TIERED, { longContextPricing });
    // 200000 * 2/M + 10000 * 8/M
    expect(Number(cost.toString())).toBeCloseTo(0.48, 12);
  });

  test("multiplier tier derives from base prices", () => {
    const smallUsage = { input_tokens: 40000, output_tokens: 1000 };
    const longContextPricing = matchLongContextPricing(smallUsage, TIERED)?.pricing ?? null;
    const cost = calculateRequestCost(smallUsage, TIERED, { longContextPricing });
    // (40000 * 1 + 1000 * 4) * 1.5 / 1M
    expect(Number(cost.toString())).toBeCloseTo(0.066, 12);
  });

  test("stacks time multipliers on the tier price, then provider and group multipliers", () => {
    const priceData: ModelPriceData = {
      ...TIERED,
      time_based_pricing: [
        { start: "00:00", end: "08:00", multiplier: 0.5, output_multiplier: 0.25 },
      ],
    };
    const timeBasedPricing = matchTimeBasedPricing(priceData, new Date("2026-12-28T01:00:00Z"));
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    const cost = calculateRequestCost(usage, priceData, {
      longContextPricing,
      timeBasedPricing,
      multiplier: 2,
      groupMultiplier: 1.5,
    });
    // (0.4 * 0.5 + 0.08 * 0.25) * 2 * 1.5
    expect(Number(cost.toString())).toBeCloseTo(0.66, 12);
  });

  test("applies time multipliers per bucket in the breakdown, including the request fee", () => {
    const priceData: ModelPriceData = { ...BASE, input_cost_per_request: 0.01 };
    const timeBasedPricing = {
      index: 0,
      label: null,
      timezone: "UTC",
      start: "00:00",
      end: "00:00",
      inputMultiplier: 0.5,
      outputMultiplier: 2,
      cacheCreationMultiplier: 0,
      cacheReadMultiplier: 10,
    };
    const breakdown = calculateRequestCostBreakdown(
      {
        input_tokens: 1000,
        output_tokens: 1000,
        cache_creation_5m_input_tokens: 1000,
        cache_creation_1h_input_tokens: 1000,
        cache_read_input_tokens: 1000,
      },
      priceData,
      { timeBasedPricing }
    );
    expect(breakdown.input).toBeCloseTo((0.01 + 0.001) * 0.5, 12);
    expect(breakdown.output).toBeCloseTo(0.008, 12);
    expect(breakdown.cache_creation).toBe(0);
    expect(breakdown.cache_read).toBeCloseTo(0.001, 12);
    expect(breakdown.total).toBeCloseTo(0.0055 + 0.008 + 0.001, 12);
  });

  test("keeps calculateRequestCost and the breakdown total consistent", () => {
    const fullUsage = {
      input_tokens: 150000,
      output_tokens: 7000,
      cache_creation_input_tokens: 3000,
      cache_read_input_tokens: 20000,
      input_image_tokens: 500,
      output_image_tokens: 200,
    };
    const priceData: ModelPriceData = {
      ...TIERED,
      input_cost_per_request: 0.002,
      time_based_pricing: [{ start: "00:00", end: "00:00", multiplier: 0.7 }],
    };
    const options = {
      longContextPricing: matchLongContextPricing(fullUsage, priceData)?.pricing ?? null,
      timeBasedPricing: matchTimeBasedPricing(priceData, new Date()),
    };
    const cost = calculateRequestCost(fullUsage, priceData, options);
    const breakdown = calculateRequestCostBreakdown(fullUsage, priceData, options);
    expect(Number(cost.toString())).toBeCloseTo(breakdown.total, 12);
  });
});

describe("tier selection against the legacy 200K/272K flat fields", () => {
  const MIXED: ModelPriceData = {
    ...BASE,
    input_cost_per_token_above_200k_tokens: 0.000004,
    output_cost_per_token_above_200k_tokens: 0.000016,
    long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 2 }],
  };

  test("the flat 200K tier bills when it is the highest threshold crossed", () => {
    const usage = { input_tokens: 250000, output_tokens: 1000 };
    expect(matchLongContextPricing(usage, MIXED)).toBeNull();
    const cost = calculateRequestCost(usage, MIXED, {
      longContextPricing: matchLongContextPricing(usage, MIXED)?.pricing ?? null,
    });
    // 250000 * 4/M + 1000 * 16/M
    expect(Number(cost.toString())).toBeCloseTo(1.016, 12);
  });

  test("the custom tier bills below the flat threshold", () => {
    const usage = { input_tokens: 150000 };
    expect(matchLongContextPricing(usage, MIXED)?.thresholdTokens).toBe(128000);
  });

  test("a custom tier above the flat threshold still wins", () => {
    const priceData: ModelPriceData = {
      ...MIXED,
      long_context_pricing_tiers: [{ threshold_tokens: 512000, input_multiplier: 3 }],
    };
    expect(matchLongContextPricing({ input_tokens: 600000 }, priceData)?.thresholdTokens).toBe(
      512000
    );
  });
});

describe("resolveSessionTierToPersist", () => {
  const MIXED_SCOPE: ModelPriceData = {
    ...BASE,
    long_context_pricing_tiers: [
      { threshold_tokens: 32000, scope: "session", input_multiplier: 2 },
      { threshold_tokens: 128000, input_multiplier: 3 },
      { threshold_tokens: 256000, scope: "session", input_multiplier: 4 },
    ],
  };

  test("returns the highest crossed session tier regardless of the billing tier", () => {
    expect(resolveSessionTierToPersist({ input_tokens: 150000 }, MIXED_SCOPE)).toBe(32000);
    expect(resolveSessionTierToPersist({ input_tokens: 300000 }, MIXED_SCOPE)).toBe(256000);
    expect(resolveSessionTierToPersist({ input_tokens: 100 }, MIXED_SCOPE)).toBeNull();
  });

  test("keeps a valid higher recorded tier and ignores an unknown one", () => {
    expect(resolveSessionTierToPersist({ input_tokens: 100 }, MIXED_SCOPE, 256000)).toBe(256000);
    expect(resolveSessionTierToPersist({ input_tokens: 40000 }, MIXED_SCOPE, 99)).toBe(32000);
    expect(resolveSessionTierToPersist({ input_tokens: 40000 }, BASE, 32000)).toBeNull();
  });
});

describe("trigger tokens, image tokens and precision", () => {
  test("counts split 5m/1h cache creation when the aggregate is missing", () => {
    const usage = {
      input_tokens: 31000,
      cache_creation_5m_input_tokens: 1000,
      cache_creation_1h_input_tokens: 1000,
    };
    expect(getLongContextTriggerInputTokens(usage)).toBe(33000);
    expect(matchLongContextPricing(usage, TIERED)?.thresholdTokens).toBe(32000);
  });

  test("image tokens without an image price use the matched tier rate", () => {
    const usage = { input_tokens: 20000, input_image_tokens: 20000, output_image_tokens: 1000 };
    const priceData: ModelPriceData = {
      ...BASE,
      long_context_pricing_tiers: [
        {
          threshold_tokens: 32000,
          input_cost_per_token: 0.000002,
          output_cost_per_token: 0.000008,
        },
      ],
    };
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    const cost = calculateRequestCost(usage, priceData, { longContextPricing });
    // (20000 + 20000) * 2/M + 1000 * 8/M
    expect(Number(cost.toString())).toBeCloseTo(0.088, 12);
  });

  test("a dedicated image price scales with the matched tier's multiplier", () => {
    const usage = { input_tokens: 40000, input_image_tokens: 1000 };
    const priceData: ModelPriceData = {
      ...TIERED,
      input_cost_per_image_token: 0.00001,
    };
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    const breakdown = calculateRequestCostBreakdown(usage, priceData, { longContextPricing });
    // 整单跳档：图片 token 同样按档位倍率（1.5x）计价
    expect(breakdown.input).toBeCloseTo(40000 * 0.0000015 + 1000 * 0.00001 * 1.5, 12);
  });

  test("multiplier tiers derive unit prices without float drift", () => {
    const [tier] = resolveLongContextPricingTiers({
      ...BASE,
      input_cost_per_token: 0.000005,
      long_context_pricing_tiers: [{ threshold_tokens: 10, input_multiplier: 1.5 }],
    });
    expect(tier.inputCostPerToken).toBe(0.0000075);

    const [derived] = resolveLongContextPricingTiers({
      ...BASE,
      long_context_pricing_tiers: [{ threshold_tokens: 10, input_cost_per_token: 0.0000015 }],
    });
    // 缓存读价随输入倍率 1.5 缩放：0.0000001 * 1.5
    expect(derived.cacheReadInputTokenCost).toBe(0.00000015);
  });
});

describe("round-2 tier selection edge cases", () => {
  const PRIORITY_ONLY_FLAT: ModelPriceData = {
    ...BASE,
    input_cost_per_token_above_200k_tokens_priority: 0.000006,
    long_context_pricing_tiers: [
      { threshold_tokens: 128000, input_cost_per_token: 0.000002, output_cost_per_token: 0.000008 },
    ],
  };

  test("priority-only flat fields do not suppress a custom tier on regular requests", () => {
    const usage = { input_tokens: 250000 };
    expect(matchLongContextPricing(usage, PRIORITY_ONLY_FLAT)?.thresholdTokens).toBe(128000);
    expect(
      matchLongContextPricing(usage, PRIORITY_ONLY_FLAT, { priorityServiceTierApplied: true })
    ).toBeNull();
  });

  test("a winning tier without an output price bills base output, not the flat price", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      output_cost_per_token_above_200k_tokens: 0.00004,
      input_cost_per_token_above_200k_tokens: 0.00001,
      long_context_pricing_tiers: [{ threshold_tokens: 512000, input_cost_per_token: 0.000003 }],
    };
    const usage = { input_tokens: 600000, output_tokens: 1000 };
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    expect(longContextPricing?.thresholdTokens).toBe(512000);
    const breakdown = calculateRequestCostBreakdown(usage, priceData, { longContextPricing });
    expect(breakdown.output).toBeCloseTo(1000 * 0.000004, 12);
  });

  test("split cache creation beats a zero aggregate in the trigger count", () => {
    expect(
      getLongContextTriggerInputTokens({
        input_tokens: 31000,
        cache_creation_input_tokens: 0,
        cache_creation_5m_input_tokens: 2000,
      })
    ).toBe(33000);
  });
});

describe("round-3 flat 200K/272K split and priority tiers", () => {
  const BOTH_FLAT: ModelPriceData = {
    ...BASE,
    input_cost_per_token_above_200k_tokens: 0.000002,
    output_cost_per_token_above_200k_tokens: 0.000008,
    input_cost_per_token_above_272k_tokens: 0.000003,
  };

  test("200K and 272K flat fields are separate thresholds", () => {
    const at250k = calculateRequestCostBreakdown(
      { input_tokens: 250000, output_tokens: 1000 },
      BOTH_FLAT
    );
    expect(at250k.input).toBeCloseTo(250000 * 0.000002, 12);
    expect(at250k.output).toBeCloseTo(1000 * 0.000008, 12);

    const at300k = calculateRequestCostBreakdown(
      { input_tokens: 300000, output_tokens: 1000 },
      BOTH_FLAT
    );
    expect(at300k.input).toBeCloseTo(300000 * 0.000003, 12);
    // 272K 档未配置输出价：回退到 200K 平铺输出价
    expect(at300k.output).toBeCloseTo(1000 * 0.000008, 12);
  });

  test("gpt family with only 200K fields keeps the historical 272K threshold", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      model_family: "gpt",
      input_cost_per_token_above_200k_tokens: 0.000002,
    };
    expect(calculateRequestCostBreakdown({ input_tokens: 250000 }, priceData).input).toBeCloseTo(
      250000 * 0.000001,
      12
    );
    expect(calculateRequestCostBreakdown({ input_tokens: 300000 }, priceData).input).toBeCloseTo(
      300000 * 0.000002,
      12
    );
  });

  test("a custom tier between the flat thresholds is overridden by the higher flat tier", () => {
    const priceData: ModelPriceData = {
      ...BOTH_FLAT,
      long_context_pricing_tiers: [{ threshold_tokens: 250000, input_multiplier: 10 }],
    };
    expect(matchLongContextPricing({ input_tokens: 260000 }, priceData)?.thresholdTokens).toBe(
      250000
    );
    expect(matchLongContextPricing({ input_tokens: 300000 }, priceData)).toBeNull();
  });

  test("a tier at the flat threshold reuses flat prices for its unspecified categories", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      input_cost_per_token_above_200k_tokens: 0.000002,
      output_cost_per_token_above_200k_tokens: 0.000008,
      long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000005 }],
    };
    const usage = { input_tokens: 250000, output_tokens: 1000 };
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    expect(longContextPricing?.thresholdTokens).toBe(200000);
    const breakdown = calculateRequestCostBreakdown(usage, priceData, { longContextPricing });
    expect(breakdown.input).toBeCloseTo(250000 * 0.000005, 12);
    expect(breakdown.output).toBeCloseTo(1000 * 0.000008, 12);
  });

  const PRIORITY_TIERS: ModelPriceData = {
    ...BASE,
    input_cost_per_token_priority: 0.000002,
    output_cost_per_token_priority: 0.000008,
    long_context_pricing_tiers: [
      {
        threshold_tokens: 32000,
        input_multiplier: 2,
        output_multiplier: 2,
        cache_read_input_multiplier: 2,
        input_cost_per_token_priority: 0.00001,
      },
    ],
  };

  test("priority requests use explicit tier priority prices, then priority base x multiplier", () => {
    const usage = { input_tokens: 40000, output_tokens: 1000, cache_read_input_tokens: 100 };
    const priority = matchLongContextPricing(usage, PRIORITY_TIERS, {
      priorityServiceTierApplied: true,
    })?.pricing;
    expect(priority?.inputCostPerToken).toBeCloseTo(0.00001, 12);
    expect(priority?.outputCostPerToken).toBeCloseTo(0.000016, 12);
    // 模型没有 priority 缓存读取基础价：保持普通档位价
    expect(priority?.cacheReadInputTokenCost).toBeCloseTo(0.0000002, 12);

    const regular = matchLongContextPricing(usage, PRIORITY_TIERS)?.pricing;
    expect(regular?.inputCostPerToken).toBeCloseTo(0.000002, 12);
    expect(regular?.outputCostPerToken).toBeCloseTo(0.000008, 12);
  });

  test("priority tier prices flow into the request cost", () => {
    const usage = { input_tokens: 40000, output_tokens: 1000 };
    const longContextPricing =
      matchLongContextPricing(usage, PRIORITY_TIERS, { priorityServiceTierApplied: true })
        ?.pricing ?? null;
    const cost = calculateRequestCost(usage, PRIORITY_TIERS, {
      longContextPricing,
      priorityServiceTierApplied: true,
    });
    expect(Number(cost.toString())).toBeCloseTo(40000 * 0.00001 + 1000 * 0.000016, 12);
  });

  test("session tiers resolve for priority requests too", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      long_context_pricing_tiers: [
        { threshold_tokens: 64000, scope: "session", input_cost_per_token_priority: 0.00001 },
      ],
    };
    expect(resolveLongContextPricingTiers(priceData, true)).toHaveLength(1);
    expect(resolveSessionTierToPersist({ input_tokens: 70000 }, priceData, null, true)).toBe(64000);
  });
});

describe("round-4 flat and priority fixes", () => {
  test("priority-only 272K fields do not affect regular requests", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      input_cost_per_token_above_200k_tokens: 0.000002,
      input_cost_per_token_above_272k_tokens_priority: 0.000006,
      long_context_pricing_tiers: [{ threshold_tokens: 250000, input_cost_per_token: 0.000003 }],
    };
    const usage = { input_tokens: 300000 };
    const regular = matchLongContextPricing(usage, priceData);
    expect(regular?.thresholdTokens).toBe(250000);
    const cost = calculateRequestCost(usage, priceData, {
      longContextPricing: regular?.pricing ?? null,
    });
    expect(Number(cost.toString())).toBeCloseTo(300000 * 0.000003, 12);
    // priority 请求越过 272K：平铺 priority 档位更高
    expect(
      matchLongContextPricing(usage, priceData, { priorityServiceTierApplied: true })
    ).toBeNull();
    expect(matchFlatLongContextThreshold(usage, priceData, true)).toBe(272000);
  });

  test("gpt family with 200K fields and only priority 272K fields keeps the 272K threshold for regular requests", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      model_family: "gpt",
      input_cost_per_token_above_200k_tokens: 0.000002,
      input_cost_per_token_above_272k_tokens_priority: 0.000006,
    };
    expect(calculateRequestCostBreakdown({ input_tokens: 250000 }, priceData).input).toBeCloseTo(
      250000 * 0.000001,
      12
    );
    expect(matchFlatLongContextThreshold({ input_tokens: 250000 }, priceData)).toBeNull();
    expect(matchFlatLongContextThreshold({ input_tokens: 300000 }, priceData)).toBe(272000);
  });

  test("a sticky tier keeps equal-threshold flat supplements on small requests", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      output_cost_per_token_above_200k_tokens: 0.000008,
      long_context_pricing_tiers: [
        { threshold_tokens: 200000, scope: "session", input_cost_per_token: 0.000002 },
      ],
    };
    const small = { input_tokens: 1000, output_tokens: 1000 };
    const sticky = matchLongContextPricing(small, priceData, {
      sessionStickyThresholdTokens: 200000,
    });
    expect(sticky?.sticky).toBe(true);
    const breakdown = calculateRequestCostBreakdown(small, priceData, {
      longContextPricing: sticky?.pricing ?? null,
    });
    expect(breakdown.input).toBeCloseTo(1000 * 0.000002, 12);
    expect(breakdown.output).toBeCloseTo(1000 * 0.000008, 12);
  });

  test("priority cache reads derive their multiplier from the tier's explicit cache read price", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000002,
      cache_read_input_token_cost: 0.0000005,
      input_cost_per_token_priority: 0.000004,
      cache_read_input_token_cost_priority: 0.000001,
      long_context_pricing_tiers: [
        {
          threshold_tokens: 128000,
          input_cost_per_token: 0.000004,
          cache_read_input_token_cost: 0.0000005,
        },
        {
          threshold_tokens: 256000,
          input_cost_per_token: 0.000004,
          cache_read_input_token_cost: 0,
        },
      ],
    };
    const at130k = matchLongContextPricing({ input_tokens: 130000 }, priceData, {
      priorityServiceTierApplied: true,
    })?.pricing;
    expect(at130k?.inputCostPerToken).toBeCloseTo(0.000008, 12);
    expect(at130k?.cacheReadInputTokenCost).toBeCloseTo(0.000001, 12);
    const at260k = matchLongContextPricing({ input_tokens: 260000 }, priceData, {
      priorityServiceTierApplied: true,
    })?.pricing;
    expect(at260k?.cacheReadInputTokenCost).toBe(0);
  });

  test("an explicit cache read price without a base keeps the explicit price for priority", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      output_cost_per_token: 0.000004,
      cache_read_input_token_cost_priority: 0.000001,
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, output_multiplier: 2, cache_read_input_token_cost: 0.0000003 },
      ],
    };
    const tier = matchLongContextPricing({ input_tokens: 2000 }, priceData, {
      priorityServiceTierApplied: true,
    })?.pricing;
    // 基础缓存读取价由输出价推导（0.4/M），显式 0.3/M 推导倍率 0.75
    expect(tier?.cacheReadInputTokenCost).toBeCloseTo(0.00000075, 12);
  });
});

describe("round-5 zero-cost evidence and tier image prices", () => {
  const nightFreeInput = matchTimeBasedPricing(
    {
      mode: "chat",
      time_based_pricing: [{ start: "00:00", end: "08:00", input_multiplier: 0 }],
    },
    new Date("2026-12-28T01:00:00Z")
  );

  test("explicit zero prices plus a zeroing window count as an intentional zero", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0,
    };
    const cost = calculateRequestCost({ input_tokens: 100, output_tokens: 50 }, priceData, {
      timeBasedPricing: nightFreeInput,
    });
    expect(cost.eq(0)).toBe(true);
    expect(getZeroCostEvidence(cost)).toEqual({ intentional: true });
  });

  test("a missing price or a zero provider multiplier is not an intentional zero", () => {
    const missingOutput: ModelPriceData = { mode: "chat", input_cost_per_token: 0.000001 };
    const cost = calculateRequestCost({ input_tokens: 100, output_tokens: 50 }, missingOutput, {
      timeBasedPricing: nightFreeInput,
    });
    expect(getZeroCostEvidence(cost)).toEqual({ intentional: false });

    const freeProvider = calculateRequestCost({ input_tokens: 100 }, BASE, { multiplier: 0 });
    expect(getZeroCostEvidence(freeProvider)).toEqual({ intentional: false });

    // 全部显式 0 价但没有动态定价参与：不算动态定价算出的 0
    const allZero = calculateRequestCost(
      { input_tokens: 100 },
      { mode: "chat", input_cost_per_token: 0 }
    );
    expect(getZeroCostEvidence(allZero)).toEqual({ intentional: false });
    expect(getZeroCostEvidence(calculateRequestCost({}, BASE))).toEqual({ intentional: false });
    expect(getZeroCostEvidence(calculateRequestCost({ input_tokens: 100 }, BASE))).toBeUndefined();
  });

  test("a zero-priced tier makes the zero intentional, including image tokens", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, input_cost_per_token: 0, input_cost_per_image_token: 0 },
      ],
    };
    const usage = { input_tokens: 2000, input_image_tokens: 100 };
    const longContextPricing = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    const cost = calculateRequestCost(usage, priceData, { longContextPricing });
    expect(getZeroCostEvidence(cost)).toEqual({ intentional: true });
  });

  test("tier image-token prices: explicit first, then base image price x tier multiplier", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      input_cost_per_image_token: 0.000005,
      output_cost_per_image_token: 0.00004,
      long_context_pricing_tiers: [
        { threshold_tokens: 128000, input_multiplier: 2, output_cost_per_image_token: 0.0001 },
      ],
    };
    const usage = { input_tokens: 130000, input_image_tokens: 1000, output_image_tokens: 10 };
    const tier = matchLongContextPricing(usage, priceData)?.pricing ?? null;
    expect(tier?.inputImageCostPerToken).toBeCloseTo(0.00001, 12);
    expect(tier?.outputImageCostPerToken).toBeCloseTo(0.0001, 12);
    const breakdown = calculateRequestCostBreakdown(usage, priceData, { longContextPricing: tier });
    expect(breakdown.input).toBeCloseTo(130000 * 0.000002 + 1000 * 0.00001, 12);
    // 输出文本价未变（档位无输出倍率）：图片输出按档位显式价
    expect(breakdown.output).toBeCloseTo(10 * 0.0001, 12);
  });

  test("an image-only tier price is still a resolvable tier", () => {
    const tiers = resolveLongContextPricingTiers({
      mode: "chat",
      long_context_pricing_tiers: [{ threshold_tokens: 1000, input_cost_per_image_token: 0.00001 }],
    });
    expect(tiers).toHaveLength(1);
    expect(tiers[0].inputImageCostPerToken).toBeCloseTo(0.00001, 12);
  });
});

describe("round-6 flat selection, 1h cache and image-only tiers", () => {
  test("a 272K standard rate beats a 200K priority rate for priority requests", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      input_cost_per_token_above_200k_tokens_priority: 0.000004,
      input_cost_per_token_above_272k_tokens: 0.000006,
      long_context_pricing_tiers: [{ threshold_tokens: 250000, input_cost_per_token: 0.000005 }],
    };
    const usage = { input_tokens: 300000, output_tokens: 0 };
    const match = matchLongContextPricing(usage, priceData, { priorityServiceTierApplied: true });
    expect(match).toBeNull();
    const cost = calculateRequestCost(usage, priceData, { priorityServiceTierApplied: true });
    expect(Number(cost)).toBeCloseTo(1.8, 10);
  });

  test("unsupported *_above_272k_tokens keys do not displace a structured tier", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      input_cost_per_token_above_200k_tokens: 0.000002,
      input_cost_per_audio_token_above_272k_tokens: 0.00001,
      long_context_pricing_tiers: [{ threshold_tokens: 250000, input_cost_per_token: 0.000005 }],
    } as ModelPriceData;
    const usage = { input_tokens: 300000, output_tokens: 0 };
    const match = matchLongContextPricing(usage, priceData);
    expect(match?.thresholdTokens).toBe(250000);
  });

  test("a cache-read 272K price without a cache-read base does not count as a flat tier", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      cache_read_input_token_cost_above_272k_tokens: 0.0000005,
      long_context_pricing_tiers: [{ threshold_tokens: 250000, input_cost_per_token: 0.000005 }],
    };
    const usage = { input_tokens: 300000, output_tokens: 0 };
    expect(matchLongContextPricing(usage, priceData)?.thresholdTokens).toBe(250000);
  });

  test("flat 1h cache premium applies with only a 1h cache base", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      cache_creation_input_token_cost_above_1hr: 0.000002,
      cache_creation_input_token_cost_above_1hr_above_200k_tokens: 0.000004,
    };
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_1h_input_tokens: 210000,
      cache_ttl: "1h" as const,
    };
    expect(matchFlatLongContextThreshold(usage, priceData)).toBe(200000);
    expect(Number(calculateRequestCost(usage, priceData))).toBeCloseTo(0.84, 10);
  });

  test("an input_multiplier tier applies to an image-only base price", () => {
    const priceData: ModelPriceData = {
      mode: "image_generation",
      input_cost_per_image_token: 0.000005,
      long_context_pricing_tiers: [{ threshold_tokens: 64000, input_multiplier: 2 }],
    };
    const tiers = resolveLongContextPricingTiers(priceData);
    expect(tiers).toHaveLength(1);
    expect(tiers[0].inputImageCostPerToken).toBeCloseTo(0.00001, 12);
  });
});

describe("round-7 zero-priced flat tiers and crossed session tiers", () => {
  test("a zero flat long-context price counts as intentional zero-cost evidence", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      input_cost_per_token_above_200k_tokens: 0,
    };
    const cost = calculateRequestCost({ input_tokens: 210000, output_tokens: 0 }, priceData);
    expect(Number(cost)).toBe(0);
    expect(getZeroCostEvidence(cost)?.intentional).toBe(true);
  });

  test("lists every session threshold the request itself crossed", () => {
    const priceData: ModelPriceData = {
      ...BASE,
      long_context_pricing_tiers: [
        { threshold_tokens: 32000, input_multiplier: 1.2 },
        { threshold_tokens: 64000, scope: "session", input_multiplier: 1.5 },
        { threshold_tokens: 128000, scope: "session", input_multiplier: 2 },
      ],
    };
    expect(resolveCrossedSessionTiers({ input_tokens: 150000 }, priceData)).toEqual([
      64000, 128000,
    ]);
    expect(resolveCrossedSessionTiers({ input_tokens: 70000 }, priceData)).toEqual([64000]);
    expect(resolveCrossedSessionTiers({ input_tokens: 100 }, priceData)).toEqual([]);
  });
});

describe("round-8 priority-only cache-read base", () => {
  test("a flat 272K priority cache-read price beats a lower structured tier", () => {
    const priceData: ModelPriceData = {
      mode: "chat",
      cache_read_input_token_cost_priority: 0.000001,
      cache_read_input_token_cost_above_272k_tokens_priority: 0.000004,
      long_context_pricing_tiers: [
        { threshold_tokens: 250000, cache_read_input_token_cost_priority: 0.000002 },
      ],
    };
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 300000 };
    expect(
      matchLongContextPricing(usage, priceData, { priorityServiceTierApplied: true })
    ).toBeNull();
    expect(
      Number(calculateRequestCost(usage, priceData, { priorityServiceTierApplied: true }))
    ).toBeCloseTo(1.2, 10);
    // ordinary requests ignore the priority base
    expect(matchFlatLongContextThreshold(usage, priceData)).toBeNull();
  });
});
