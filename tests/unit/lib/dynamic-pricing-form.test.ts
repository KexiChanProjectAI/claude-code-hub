import { describe, expect, test } from "vitest";
import { isValidTimezone } from "@/lib/utils/dynamic-pricing";
import {
  buildTiersFromRows,
  buildWindowsFromRows,
  clearTierRawMultiplier,
  createEmptyTierRow,
  createEmptyWindowRow,
  findDynamicPricingConflict,
  formatTokenCount,
  getTierInheritedPrice,
  getTierRawMultiplier,
  getTierRawMultipliers,
  mergeDynamicPricingIntoExtra,
  resolveFlatTierSupplement,
  tierRowsFromPriceData,
  updateBadInput,
  windowRowsFromPriceData,
} from "@/lib/utils/dynamic-pricing-form";

describe("formatTokenCount", () => {
  test("formats round thresholds", () => {
    expect(formatTokenCount("272000")).toBe("272K");
    expect(formatTokenCount("1000000")).toBe("1M");
    expect(formatTokenCount("1500000")).toBe("1.5M");
    expect(formatTokenCount("1234")).toBe("1,234");
    expect(formatTokenCount("")).toBeNull();
    expect(formatTokenCount("-5")).toBeNull();
    expect(formatTokenCount("1.5")).toBeNull();
  });
});

describe("tier rows", () => {
  test("loads the legacy tier first and converts prices to per million", () => {
    const rows = tierRowsFromPriceData({
      long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 },
      long_context_pricing_tiers: [
        {
          threshold_tokens: 272000,
          scope: "session",
          input_cost_per_token: 0.000005,
          output_cost_per_token: 0.0000225,
        },
        "junk" as never,
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0].thresholdTokens).toBe("200000");
    expect(rows[0].prices.input).toBe("");
    expect(getTierRawMultiplier(rows[0], "input")).toBe(2);
    expect(getTierRawMultiplier(rows[0], "output")).toBeNull();
    expect(rows[1].scope).toBe("session");
    expect(rows[1].prices.input).toBe("5");
    expect(rows[1].prices.output).toBe("22.5");
  });

  test("returns no rows without tiers", () => {
    expect(tierRowsFromPriceData({})).toEqual([]);
  });

  test("builds tiers, keeping raw fields and dropping cleared prices", () => {
    const [legacy] = tierRowsFromPriceData({
      long_context_pricing: {
        threshold_tokens: 200000,
        input_multiplier: 2,
        input_cost_per_token: 0.000009,
      },
    });
    legacy.prices.input = "";
    legacy.prices.output = "30";
    legacy.scope = "session";

    const result = buildTiersFromRows([legacy]);
    expect(result).toEqual({
      ok: true,
      value: [
        {
          threshold_tokens: 200000,
          scope: "session",
          input_multiplier: 2,
          output_cost_per_token: 0.00003,
        },
      ],
    });
  });

  test("reports tier errors with the row index", () => {
    const valid = { ...createEmptyTierRow(), thresholdTokens: "1000" };
    valid.prices.input = "1";

    const noThreshold = createEmptyTierRow();
    expect(buildTiersFromRows([valid, noThreshold])).toEqual({
      ok: false,
      error: { kind: "tier", index: 1, field: "thresholdTokens" },
    });

    const duplicate = { ...valid, id: "dup" };
    expect(buildTiersFromRows([valid, duplicate])).toEqual({
      ok: false,
      error: { kind: "tier", index: 1, field: "duplicate" },
    });

    const badPrice = { ...valid, prices: { ...valid.prices, output: "-1" } };
    expect(buildTiersFromRows([badPrice])).toEqual({
      ok: false,
      error: { kind: "tier", index: 0, field: "price" },
    });

    const empty = { ...createEmptyTierRow(), thresholdTokens: "1000" };
    expect(buildTiersFromRows([empty])).toEqual({
      ok: false,
      error: { kind: "tier", index: 0, field: "empty" },
    });
  });
});

describe("window rows", () => {
  test("round-trips windows and keeps unknown fields", () => {
    const rows = windowRowsFromPriceData({
      time_based_pricing: [
        {
          label: "Night",
          timezone: "Asia/Shanghai",
          start: "00:30",
          end: "08:30",
          days: [1, 2, 3],
          multiplier: 0.5,
          output_multiplier: 0.25,
          effective_until: "2027-06-01T00:00:00Z",
        },
        { start: "00:00", end: "00:00", multiplier: 0.9 },
      ],
    });
    expect(rows[0].multipliers.output).toBe("0.25");
    expect(rows[1].timezone).toBe("UTC");
    expect(rows[1].days).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const result = buildWindowsFromRows(rows, isValidTimezone);
    expect(result).toEqual({
      ok: true,
      value: [
        {
          label: "Night",
          timezone: "Asia/Shanghai",
          start: "00:30",
          end: "08:30",
          days: [1, 2, 3],
          multiplier: 0.5,
          output_multiplier: 0.25,
          effective_until: "2027-06-01T00:00:00Z",
        },
        { timezone: "UTC", start: "00:00", end: "00:00", multiplier: 0.9 },
      ],
    });
  });

  test("returns no rows without windows", () => {
    expect(windowRowsFromPriceData({})).toEqual([]);
  });

  test("clears a removed label and an emptied multiplier", () => {
    const [row] = windowRowsFromPriceData({
      time_based_pricing: [
        { label: "x", start: "00:00", end: "01:00", multiplier: 0.5, input_multiplier: 0.2 },
      ],
    });
    row.label = " ";
    row.multiplier = "";
    const result = buildWindowsFromRows([row], isValidTimezone);
    expect(result).toEqual({
      ok: true,
      value: [{ timezone: "UTC", start: "00:00", end: "01:00", input_multiplier: 0.2 }],
    });
  });

  test("reports window errors", () => {
    const base = { ...createEmptyWindowRow(), multiplier: "0.5" };
    const cases: Array<[Partial<typeof base>, string]> = [
      [{ start: "25:00" }, "start"],
      [{ end: "" }, "end"],
      [{ timezone: "Mars/Base" }, "timezone"],
      [{ days: [] }, "days"],
      [{ multiplier: "abc" }, "multiplier"],
      [{ multipliers: { ...base.multipliers, output: "-1" } }, "multiplier"],
      [{ multiplier: "" }, "empty"],
    ];
    for (const [patch, field] of cases) {
      expect(buildWindowsFromRows([{ ...base, ...patch }], isValidTimezone)).toEqual({
        ok: false,
        error: { kind: "window", index: 0, field },
      });
    }
  });
});

describe("mergeDynamicPricingIntoExtra", () => {
  test("editor rows replace JSON fields; empty editors keep hand-written JSON", () => {
    const extra = { foo: 1, time_based_pricing: [{ start: "00:00", end: "01:00", multiplier: 2 }] };
    const tiers = [{ threshold_tokens: 10, input_multiplier: 2 }];
    expect(mergeDynamicPricingIntoExtra(extra, tiers, [])).toEqual({
      ...extra,
      long_context_pricing_tiers: tiers,
    });
    const windows = [{ start: "02:00", end: "03:00", multiplier: 0.5 }];
    expect(mergeDynamicPricingIntoExtra(extra, [], windows).time_based_pricing).toBe(windows);
  });
});

describe("tier price editing", () => {
  test("a typed price replaces the stale multiplier for that field", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        { threshold_tokens: 200000, input_multiplier: 2, output_multiplier: 3 },
      ],
    });
    row.prices.input = "1.5";
    const result = buildTiersFromRows([row]);
    expect(result).toEqual({
      ok: true,
      value: [{ threshold_tokens: 200000, input_cost_per_token: 0.0000015, output_multiplier: 3 }],
    });
  });

  test("an unchanged explicit price keeps its multiplier and round-trips exactly", () => {
    const tier = {
      threshold_tokens: 200000,
      input_cost_per_token: 0.0000012345678901234,
      input_multiplier: 2,
      cache_read_input_multiplier: 3,
    };
    const [row] = tierRowsFromPriceData({ long_context_pricing_tiers: [tier] });
    expect(buildTiersFromRows([row])).toEqual({ ok: true, value: [tier] });
  });

  test("keeps unchanged prices exactly instead of rounding them", () => {
    const precise = 0.0000012345678901234;
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [{ threshold_tokens: 1000, input_cost_per_token: precise }],
    });
    const result = buildTiersFromRows([row]);
    expect(result.ok && result.value[0].input_cost_per_token).toBe(precise);
  });

  test("converts edited prices with decimal arithmetic", () => {
    const row = { ...createEmptyTierRow(), thresholdTokens: "1000" };
    row.prices.input = "0.3";
    const result = buildTiersFromRows([row]);
    expect(result.ok && result.value[0].input_cost_per_token).toBe(0.0000003);
  });

  test("dedupes rows by threshold with the legacy tier first", () => {
    const rows = tierRowsFromPriceData({
      long_context_pricing: { threshold_tokens: 128000, input_multiplier: 2 },
      long_context_pricing_tiers: [
        { threshold_tokens: 128000, input_multiplier: 3 },
        { threshold_tokens: 256000, input_multiplier: 4 },
      ],
    });
    expect(rows.map((row) => row.thresholdTokens)).toEqual(["128000", "256000"]);
    expect(getTierRawMultiplier(rows[0], "input")).toBe(2);
  });
});

describe("getTierInheritedPrice", () => {
  const basePrices = {
    input: "1",
    output: "4",
    cacheRead: "0.1",
    cacheWrite5m: "1.25",
    cacheWrite1h: "",
  };

  test("cache fields follow the multiplier derived from a typed input price", () => {
    const row = { ...createEmptyTierRow(), thresholdTokens: "1000" };
    row.prices.input = "2";
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)).toEqual({
      value: "0.2",
      multiplier: 2,
    });
    // 1h 缓存基础价缺失时按输入价 x2 推算
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)).toEqual({
      value: "4",
      multiplier: 2,
    });
    // 输出没有倍率时沿用基础价
    expect(getTierInheritedPrice(row, "output", basePrices)).toEqual({
      value: "4",
      multiplier: null,
    });
  });

  test("uses raw multipliers, preferring the field's own", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, input_multiplier: 2, cache_read_input_multiplier: 5 },
      ],
    });
    expect(getTierInheritedPrice(row, "input", basePrices)?.value).toBe("2");
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)?.value).toBe("0.5");
    expect(getTierInheritedPrice(row, "cacheWrite5m", basePrices)?.value).toBe("2.5");
  });

  test("1h cache falls back to the 5m multiplier", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [{ threshold_tokens: 1000, cache_creation_input_multiplier: 3 }],
    });
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)?.multiplier).toBe(3);
  });

  test("returns null without a base price and derives cache read from output", () => {
    const row = createEmptyTierRow();
    const empty = { input: "", output: "", cacheRead: "", cacheWrite5m: "", cacheWrite1h: "" };
    expect(getTierInheritedPrice(row, "input", empty)).toBeNull();
    expect(getTierInheritedPrice(row, "cacheRead", { ...empty, output: "10" })?.value).toBe("1");
    expect(getTierInheritedPrice(row, "cacheWrite1h", { ...empty, cacheWrite5m: "3" })?.value).toBe(
      "3"
    );
  });

  test("a typed input price with no base input gives no multiplier", () => {
    const row = createEmptyTierRow();
    row.prices.input = "2";
    expect(getTierInheritedPrice(row, "cacheRead", { ...basePrices, input: "" })).toEqual({
      value: "0.1",
      multiplier: null,
    });
  });
});

describe("window effective range and normalization", () => {
  const base = { ...createEmptyWindowRow(), multiplier: "0.5" };

  test("writes trimmed times, integer days and the effective range", () => {
    const result = buildWindowsFromRows(
      [
        {
          ...base,
          start: " 00:30 ",
          end: "08:30 ",
          days: [3, 1.5, 1],
          effectiveFrom: " 2027-01-01T00:00:00+08:00 ",
          effectiveUntil: "2027-02-01T00:00:00Z",
        },
      ],
      isValidTimezone
    );
    expect(result).toEqual({
      ok: true,
      value: [
        {
          timezone: "Asia/Shanghai",
          start: "00:30",
          end: "08:30",
          days: [1, 3],
          multiplier: 0.5,
          effective_from: "2027-01-01T00:00:00+08:00",
          effective_until: "2027-02-01T00:00:00Z",
        },
      ],
    });
  });

  test("clears a removed effective range", () => {
    const [row] = windowRowsFromPriceData({
      time_based_pricing: [
        {
          start: "00:00",
          end: "01:00",
          multiplier: 0.5,
          effective_from: "2027-01-01T00:00:00Z",
          effective_until: "2027-02-01T00:00:00Z",
        },
      ],
    });
    expect(row.effectiveFrom).toBe("2027-01-01T00:00:00Z");
    row.effectiveFrom = "";
    row.effectiveUntil = "";
    const result = buildWindowsFromRows([row], isValidTimezone);
    expect(result.ok && result.value[0]).toEqual({
      timezone: "UTC",
      start: "00:00",
      end: "01:00",
      multiplier: 0.5,
    });
  });

  test("rejects malformed or reversed effective ranges", () => {
    const cases: Array<[Partial<typeof base>, string]> = [
      [{ effectiveFrom: "2027-01-01" }, "effectiveFrom"],
      [{ effectiveFrom: "2027-01-01T00:00:00" }, "effectiveFrom"],
      [{ effectiveUntil: "soon" }, "effectiveUntil"],
      [
        { effectiveFrom: "2027-02-01T00:00:00Z", effectiveUntil: "2027-01-01T00:00:00Z" },
        "effectiveRange",
      ],
    ];
    for (const [patch, field] of cases) {
      expect(buildWindowsFromRows([{ ...base, ...patch }], isValidTimezone)).toEqual({
        ok: false,
        error: { kind: "window", index: 0, field },
      });
    }
  });
});

describe("editor and advanced JSON", () => {
  test("drops the legacy single tier once the editor writes tiers", () => {
    const merged = mergeDynamicPricingIntoExtra(
      { long_context_pricing: { threshold_tokens: 1, input_multiplier: 2 } },
      [{ threshold_tokens: 10, input_multiplier: 2 }],
      []
    );
    expect(merged).toEqual({
      long_context_pricing_tiers: [{ threshold_tokens: 10, input_multiplier: 2 }],
    });
  });

  test("reports conflicts only when both sides configure the same kind", () => {
    expect(findDynamicPricingConflict({ long_context_pricing: {} }, true, false)).toBe("tiers");
    expect(findDynamicPricingConflict({ long_context_pricing_tiers: [] }, true, true)).toBe(
      "tiers"
    );
    expect(findDynamicPricingConflict({ time_based_pricing: [] }, true, true)).toBe("windows");
    expect(findDynamicPricingConflict({ time_based_pricing: [] }, true, false)).toBeNull();
    expect(findDynamicPricingConflict({ long_context_pricing: {} }, false, true)).toBeNull();
  });
});

describe("tier raw multipliers and priority prices", () => {
  const basePrices = {
    input: "1",
    output: "4",
    cacheRead: "0.1",
    cacheWrite5m: "",
    cacheWrite1h: "",
  };

  test("lists and clears raw multipliers", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, input_multiplier: 2, cache_read_input_multiplier: 0.5 },
      ],
    });
    expect(getTierRawMultipliers(row)).toEqual([
      { field: "input", value: 2 },
      { field: "cacheRead", value: 0.5 },
    ]);
    const cleared = clearTierRawMultiplier(row, "input");
    expect(getTierRawMultipliers(cleared)).toEqual([{ field: "cacheRead", value: 0.5 }]);
    expect(row.raw.input_multiplier).toBe(2);
    expect(buildTiersFromRows([cleared])).toEqual({
      ok: true,
      value: [{ threshold_tokens: 1000, cache_read_input_multiplier: 0.5 }],
    });
  });

  test("an unchanged explicit price keeps the raw multiplier in the preview, like billing", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, input_cost_per_token: 0.000002, input_multiplier: 3 },
      ],
    });
    expect(row.prices.input).toBe("2");
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)).toEqual({
      value: "0.3",
      multiplier: 3,
    });
    row.prices.input = "5";
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)).toEqual({
      value: "0.5",
      multiplier: 5,
    });
  });

  test("round-trips priority prices exactly and saves edited ones per token", () => {
    const tier = {
      threshold_tokens: 272000,
      input_multiplier: 2,
      input_cost_per_token_priority: 0.0000012345678901234,
      output_cost_per_token_priority: 0.00003,
      cache_read_input_token_cost_priority: 0.0000005,
    };
    const [row] = tierRowsFromPriceData({ long_context_pricing_tiers: [tier] });
    expect(row.priorityPrices).toEqual({ input: "1.23456789012", output: "30", cacheRead: "0.5" });
    expect(buildTiersFromRows([row])).toEqual({ ok: true, value: [tier] });

    row.priorityPrices.output = "40";
    row.priorityPrices.cacheRead = "";
    const result = buildTiersFromRows([row]);
    expect(result.ok && result.value[0]).toEqual({
      threshold_tokens: 272000,
      input_multiplier: 2,
      input_cost_per_token_priority: 0.0000012345678901234,
      output_cost_per_token_priority: 0.00004,
    });
  });

  test("a priority-only tier is valid and bad priority prices are rejected", () => {
    const row = { ...createEmptyTierRow(), thresholdTokens: "1000" };
    row.priorityPrices.input = "3";
    expect(buildTiersFromRows([row])).toEqual({
      ok: true,
      value: [{ threshold_tokens: 1000, input_cost_per_token_priority: 0.000003 }],
    });
    row.priorityPrices.input = "-1";
    expect(buildTiersFromRows([row])).toEqual({
      ok: false,
      error: { kind: "tier", index: 0, field: "price" },
    });
  });
});

describe("preview follows the serialized row (GPT #13)", () => {
  const basePrices = {
    input: "1",
    output: "4",
    cacheRead: "0.1",
    cacheWrite5m: "1.25",
    cacheWrite1h: "2",
  };

  test("an explicit 5m price drops the 5m multiplier, so 1h falls back to the base price", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [{ threshold_tokens: 1000, cache_creation_input_multiplier: 3 }],
    });
    // 载入时 1h 沿用 5m 倍率
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)).toEqual({
      value: "6",
      multiplier: 3,
    });
    row.prices.cacheWrite5m = "4";
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)).toEqual({
      value: "2",
      multiplier: null,
    });
    expect(getTierRawMultipliers(row)).toEqual([]);
    // 序列化结果同样不再带 5m 倍率
    const result = buildTiersFromRows([row]);
    expect(result.ok && result.value[0]).toEqual({
      threshold_tokens: 1000,
      cache_creation_input_token_cost: 0.000004,
    });
  });

  test("with an input multiplier, 1h falls back to it after the 5m multiplier is superseded", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        { threshold_tokens: 1000, input_multiplier: 2, cache_creation_input_multiplier: 3 },
      ],
    });
    row.prices.cacheWrite5m = "4";
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)).toEqual({
      value: "4",
      multiplier: 2,
    });
    // 5m 显式价不会成为 cache read 的倍率来源
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)?.multiplier).toBe(2);
  });

  test("an unchanged explicit 5m price keeps its multiplier for 1h", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        {
          threshold_tokens: 1000,
          cache_creation_input_token_cost: 0.000004,
          cache_creation_input_multiplier: 3,
        },
      ],
    });
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)?.value).toBe("6");
  });

  test("a superseded 1h multiplier is gone and an own 1h multiplier wins over 5m", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [
        {
          threshold_tokens: 1000,
          cache_creation_input_multiplier: 3,
          cache_creation_input_multiplier_above_1hr: 5,
        },
      ],
    });
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)?.value).toBe("10");
    row.prices.input = "2";
    // 改动输入价不会影响 1h 自身的倍率
    expect(getTierInheritedPrice(row, "cacheWrite1h", basePrices)?.value).toBe("10");
    expect(getTierInheritedPrice(row, "cacheRead", basePrices)?.value).toBe("0.2");
  });
});

describe("tier image-token prices", () => {
  test("an image-only tier round-trips and counts as priced", () => {
    const tier = { threshold_tokens: 1000, input_cost_per_image_token: 0.0000012345678901234 };
    const [row] = tierRowsFromPriceData({ long_context_pricing_tiers: [tier] });
    expect(buildTiersFromRows([row])).toEqual({ ok: true, value: [tier] });
    row.imagePrices.output = "40";
    const result = buildTiersFromRows([row]);
    expect(result.ok && result.value[0].output_cost_per_image_token).toBe(0.00004);
    row.imagePrices.output = "x";
    expect(buildTiersFromRows([row])).toEqual({
      ok: false,
      error: { kind: "tier", index: 0, field: "price" },
    });
  });
});

describe("legacy flat long-context supplements", () => {
  const basePrices = {
    input: "1",
    output: "4",
    cacheRead: "0.1",
    cacheWrite5m: "1.25",
    cacheWrite1h: "",
  };
  const flatFields = {
    input_cost_per_token_above_200k_tokens: 0.000002,
    output_cost_per_token_above_200k_tokens: 0.000008,
    cache_read_input_token_cost_above_200k_tokens: 0.0000002,
    cache_creation_input_token_cost_above_200k_tokens: 0.0000025,
  };

  test("supplements only a tier at exactly the flat threshold", () => {
    expect(resolveFlatTierSupplement(flatFields, 200000)).toMatchObject({
      input: 0.000002,
      output: 0.000008,
      cacheRead: 0.0000002,
      cacheCreation: 0.0000025,
      cacheCreation1h: 0.0000025,
    });
    expect(resolveFlatTierSupplement(flatFields, 128000)).toBeNull();
    expect(resolveFlatTierSupplement(flatFields, 272000)).toBeNull();
    expect(resolveFlatTierSupplement({}, 200000)).toBeNull();
    expect(resolveFlatTierSupplement(null, 200000)).toBeNull();
    expect(resolveFlatTierSupplement(flatFields, Number.NaN)).toBeNull();
  });

  test("gpt models with only 200K fields use the 272000 threshold", () => {
    const gpt = { ...flatFields, model_family: "gpt" };
    expect(resolveFlatTierSupplement(gpt, 200000)).toBeNull();
    expect(resolveFlatTierSupplement(gpt, 272000)?.output).toBe(0.000008);
  });

  test("272K fields win at 272000 and fall back to 200K fields per category", () => {
    const both = {
      ...flatFields,
      output_cost_per_token_above_272k_tokens: 0.000012,
      cache_creation_input_token_cost_above_1hr_above_272k_tokens: 0.000005,
    };
    expect(resolveFlatTierSupplement(both, 272000)).toMatchObject({
      input: 0.000002,
      output: 0.000012,
      cacheCreation1h: 0.000005,
    });
    // 272K 字段存在时 200K 档仍按 200K 字段补充
    expect(resolveFlatTierSupplement(both, 200000)?.output).toBe(0.000008);
  });

  test("the preview uses flat prices for unspecified categories, gated on real cache bases", () => {
    const row = { ...createEmptyTierRow(), thresholdTokens: "200000" };
    row.prices.input = "2";
    const flat = resolveFlatTierSupplement(flatFields, 200000);
    expect(getTierInheritedPrice(row, "output", basePrices, flat)).toEqual({
      value: "8",
      multiplier: null,
      flat: true,
    });
    // 档位倍率可解析出价格时优先于平铺价
    expect(getTierInheritedPrice(row, "cacheRead", basePrices, flat)?.value).toBe("0.2");
    expect(getTierInheritedPrice(row, "cacheRead", basePrices, flat)?.flat).toBeUndefined();
    const noMultiplier = { ...createEmptyTierRow(), thresholdTokens: "200000" };
    noMultiplier.prices.output = "9";
    expect(getTierInheritedPrice(noMultiplier, "cacheRead", basePrices, flat)?.flat).toBe(true);
    // 没有真实缓存基础价时缓存平铺价不生效
    expect(
      getTierInheritedPrice(noMultiplier, "cacheRead", { ...basePrices, cacheRead: "" }, flat)
    ).toEqual({ value: "0.1", multiplier: null });
    expect(
      getTierInheritedPrice(noMultiplier, "cacheWrite5m", { ...basePrices, cacheWrite5m: "" }, flat)
        ?.flat
    ).toBeUndefined();
    expect(getTierInheritedPrice(noMultiplier, "cacheWrite1h", basePrices, flat)).toEqual({
      value: "2.5",
      multiplier: null,
      flat: true,
    });
  });

  test("a 1h flat price needs a 1h or a 5m cache creation base (round 7 #12)", () => {
    const flat = resolveFlatTierSupplement(
      {
        output_cost_per_token_above_200k_tokens: 0.000008,
        cache_creation_input_token_cost_above_1hr_above_200k_tokens: 0.000005,
        cache_creation_input_token_cost_above_200k_tokens: 0.0000025,
      },
      200000
    );
    const row = { ...createEmptyTierRow(), thresholdTokens: "200000" };
    row.prices.output = "9";
    const only1h = { ...basePrices, cacheWrite5m: "", cacheWrite1h: "2" };
    expect(getTierInheritedPrice(row, "cacheWrite1h", only1h, flat)).toEqual({
      value: "5",
      multiplier: null,
      flat: true,
    });
    // 5m 平铺价仍只认 5m 基础价
    expect(getTierInheritedPrice(row, "cacheWrite5m", only1h, flat)?.flat).toBeUndefined();
    const noCache = { ...basePrices, cacheWrite5m: "", cacheWrite1h: "" };
    expect(getTierInheritedPrice(row, "cacheWrite1h", noCache, flat)?.flat).toBeUndefined();
  });

  test("only billable fields with a usable base count as a flat tier (Gemini)", () => {
    const noBases = { cacheCreation: false, cacheCreation1h: false, cacheRead: false };
    // 不在计费白名单中的 *_above_200k_tokens 字段不算平铺档
    expect(
      resolveFlatTierSupplement({ output_cost_per_image_above_200k_tokens: 0.01 }, 200000)
    ).toBeNull();
    // priority 字段在普通请求中不生效
    expect(
      resolveFlatTierSupplement({ input_cost_per_token_above_200k_tokens_priority: 1e-6 }, 200000)
    ).toBeNull();
    // 只有缓存类平铺价时需要对应的缓存基础价
    const cacheOnly = { cache_read_input_token_cost_above_200k_tokens: 2e-7 };
    expect(resolveFlatTierSupplement(cacheOnly, 200000, noBases)).toBeNull();
    expect(
      resolveFlatTierSupplement({ ...cacheOnly, cache_read_input_token_cost: 1e-7 }, 200000)
    ).toMatchObject({ cacheRead: 2e-7 });
    const creation5m = { cache_creation_input_token_cost_above_200k_tokens: 2.5e-6 };
    expect(resolveFlatTierSupplement(creation5m, 200000, noBases)).toBeNull();
    // 5m 平铺价也会补 1h，因此只有 1h 基础价时同样生效
    expect(
      resolveFlatTierSupplement(creation5m, 200000, { ...noBases, cacheCreation1h: true })
    ).toMatchObject({ cacheCreation: 2.5e-6 });
    const creation1h = { cache_creation_input_token_cost_above_1hr_above_200k_tokens: 5e-6 };
    expect(resolveFlatTierSupplement(creation1h, 200000, noBases)).toBeNull();
    expect(
      resolveFlatTierSupplement(
        { ...creation1h, cache_creation_input_token_cost_above_1hr: 4e-6 },
        200000
      )
    ).toMatchObject({ cacheCreation1h: 5e-6 });
    // 272K 档同样按白名单判断：无效的 272K 字段不会遮住 200K 档
    const gpt = {
      model_family: "gpt",
      input_cost_per_token_above_200k_tokens: 2e-6,
      output_cost_per_image_above_272k_tokens: 0.01,
    };
    expect(resolveFlatTierSupplement(gpt, 272000)?.input).toBe(2e-6);
  });
});

describe("unparseable number inputs (round 7 #11)", () => {
  test("updateBadInput adds and removes keys", () => {
    const added = updateBadInput(undefined, "price.input", true);
    expect(added).toEqual(["price.input"]);
    expect(updateBadInput(added, "threshold", true)).toEqual(["price.input", "threshold"]);
    expect(updateBadInput(added, "price.input", false)).toBeUndefined();
    expect(updateBadInput(undefined, "price.input", false)).toBeUndefined();
  });

  test("a bad tier input blocks the build instead of dropping the price", () => {
    const [row] = tierRowsFromPriceData({
      long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000002 }],
    });
    expect(buildTiersFromRows([{ ...row, prices: { ...row.prices, input: "" } }]).ok).toBe(false);
    const withOutput = { ...row, prices: { ...row.prices, output: "8" } };
    for (const key of ["price.input", "priority.input", "image.output"]) {
      expect(
        buildTiersFromRows([
          { ...withOutput, prices: { ...withOutput.prices, input: "" }, badInput: [key] },
        ])
      ).toEqual({ ok: false, error: { kind: "tier", index: 0, field: "price" } });
    }
    expect(buildTiersFromRows([{ ...withOutput, badInput: ["threshold"] }])).toEqual({
      ok: false,
      error: { kind: "tier", index: 0, field: "thresholdTokens" },
    });
    expect(buildTiersFromRows([{ ...withOutput, badInput: undefined }]).ok).toBe(true);
  });

  test("a bad window multiplier blocks the build", () => {
    const row = { ...createEmptyWindowRow(), multiplier: "0.5" };
    expect(buildWindowsFromRows([row], isValidTimezone).ok).toBe(true);
    for (const key of ["multiplier", "multipliers.output"]) {
      expect(buildWindowsFromRows([{ ...row, badInput: [key] }], isValidTimezone)).toEqual({
        ok: false,
        error: { kind: "window", index: 0, field: "multiplier" },
      });
    }
  });
});
