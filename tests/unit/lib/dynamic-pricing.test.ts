import { describe, expect, test } from "vitest";
import {
  getZonedDayAndMinutes,
  isTimeBasedPricingWindowActive,
  isValidEffectiveInstant,
  isValidTimezone,
  MAX_LONG_CONTEXT_THRESHOLD_TOKENS,
  matchTimeBasedPricing,
  parseClockMinutes,
  validateDynamicPricing,
  validateLongContextPricingTiers,
  validateTimeBasedPricing,
} from "@/lib/utils/dynamic-pricing";

// 2026-12-28 是周一
const at = (iso: string) => new Date(iso);

describe("parseClockMinutes", () => {
  test("parses HH:MM", () => {
    expect(parseClockMinutes("00:00")).toBe(0);
    expect(parseClockMinutes("08:30")).toBe(510);
    expect(parseClockMinutes(" 23:59 ")).toBe(1439);
  });

  test("rejects malformed values", () => {
    expect(parseClockMinutes("24:00")).toBeNull();
    expect(parseClockMinutes("8:30")).toBeNull();
    expect(parseClockMinutes("08:60")).toBeNull();
    expect(parseClockMinutes(830)).toBeNull();
    expect(parseClockMinutes(undefined)).toBeNull();
  });
});

describe("timezone helpers", () => {
  test("validates IANA names", () => {
    expect(isValidTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("Mars/Base")).toBe(false);
    expect(isValidTimezone("")).toBe(false);
    expect(isValidTimezone(8)).toBe(false);
  });

  test("returns ISO weekday and minutes in the zone", () => {
    // UTC 周日 16:30 = 上海周一 00:30
    expect(getZonedDayAndMinutes(at("2026-12-27T16:30:00Z"), "Asia/Shanghai")).toEqual({
      isoDay: 1,
      minutes: 30,
    });
    expect(getZonedDayAndMinutes(at("2026-12-27T16:30:00Z"), "UTC")).toEqual({
      isoDay: 7,
      minutes: 990,
    });
  });

  test("returns null for an invalid zone or date", () => {
    expect(getZonedDayAndMinutes(at("2026-12-27T16:30:00Z"), "Mars/Base")).toBeNull();
    expect(getZonedDayAndMinutes(new Date(Number.NaN), "UTC")).toBeNull();
  });
});

describe("isTimeBasedPricingWindowActive", () => {
  const night = { timezone: "Asia/Shanghai", start: "00:30", end: "08:30", multiplier: 0.5 };

  test("matches inside a same-day window, end exclusive", () => {
    expect(isTimeBasedPricingWindowActive(night, at("2026-12-27T16:30:00Z"))).toBe(true);
    expect(isTimeBasedPricingWindowActive(night, at("2026-12-28T00:29:59Z"))).toBe(true);
    expect(isTimeBasedPricingWindowActive(night, at("2026-12-28T00:30:00Z"))).toBe(false);
    expect(isTimeBasedPricingWindowActive(night, at("2026-12-27T16:29:00Z"))).toBe(false);
  });

  test("defaults the timezone to UTC", () => {
    const window = { start: "00:00", end: "01:00", multiplier: 0.5 };
    expect(isTimeBasedPricingWindowActive(window, at("2026-12-28T00:10:00Z"))).toBe(true);
    expect(isTimeBasedPricingWindowActive(window, at("2026-12-28T01:10:00Z"))).toBe(false);
  });

  test("crosses midnight and attributes the after-midnight part to the start day", () => {
    // 周五 22:00 到 周六 06:00（UTC），仅周五开始
    const window = { start: "22:00", end: "06:00", days: [5], multiplier: 0.5 };
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-01T23:00:00Z"))).toBe(true); // 周五
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-02T05:59:00Z"))).toBe(true); // 周六凌晨
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-02T23:00:00Z"))).toBe(false); // 周六晚
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-01T05:00:00Z"))).toBe(false); // 周五凌晨
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-01T12:00:00Z"))).toBe(false);
  });

  test("treats equal start and end as the whole day", () => {
    const weekend = { start: "00:00", end: "00:00", days: [6, 7], multiplier: 0.8 };
    expect(isTimeBasedPricingWindowActive(weekend, at("2027-01-02T12:00:00Z"))).toBe(true);
    expect(isTimeBasedPricingWindowActive(weekend, at("2027-01-01T12:00:00Z"))).toBe(false);
  });

  test("respects the effective range", () => {
    const promo = {
      start: "00:00",
      end: "00:00",
      multiplier: 0.5,
      effective_from: "2027-01-01T00:00:00Z",
      effective_until: "2027-01-08T00:00:00Z",
    };
    expect(isTimeBasedPricingWindowActive(promo, at("2026-12-31T23:59:00Z"))).toBe(false);
    expect(isTimeBasedPricingWindowActive(promo, at("2027-01-01T00:00:00Z"))).toBe(true);
    expect(isTimeBasedPricingWindowActive(promo, at("2027-01-08T00:00:00Z"))).toBe(false);
  });

  test("never matches a malformed window", () => {
    const base = { start: "00:00", end: "08:00", multiplier: 0.5 };
    const now = at("2026-12-28T01:00:00Z");
    expect(isTimeBasedPricingWindowActive({ ...base, start: "bad" }, now)).toBe(false);
    expect(isTimeBasedPricingWindowActive({ ...base, timezone: "Mars/Base" }, now)).toBe(false);
    expect(isTimeBasedPricingWindowActive({ ...base, days: [] }, now)).toBe(false);
    expect(isTimeBasedPricingWindowActive({ ...base, days: [8] }, now)).toBe(false);
    expect(isTimeBasedPricingWindowActive({ ...base, effective_from: "nope" }, now)).toBe(false);
  });
});

describe("matchTimeBasedPricing", () => {
  test("returns null without windows", () => {
    expect(matchTimeBasedPricing({}, at("2026-12-28T01:00:00Z"))).toBeNull();
  });

  test("takes the first active window and resolves per-category fallbacks", () => {
    const match = matchTimeBasedPricing(
      {
        time_based_pricing: [
          { start: "10:00", end: "11:00", multiplier: 0.1 },
          {
            label: " night ",
            start: "00:00",
            end: "08:00",
            multiplier: 0.5,
            output_multiplier: 0.25,
          },
          { start: "00:00", end: "00:00", multiplier: 0.9 },
        ],
      },
      at("2026-12-28T01:00:00Z")
    );

    expect(match).toEqual({
      index: 1,
      label: "night",
      timezone: "UTC",
      start: "00:00",
      end: "08:00",
      inputMultiplier: 0.5,
      outputMultiplier: 0.25,
      cacheCreationMultiplier: 0.5,
      cacheReadMultiplier: 0.5,
    });
  });

  test("defaults unspecified categories to 1 when only some are set", () => {
    const match = matchTimeBasedPricing(
      { time_based_pricing: [{ start: "00:00", end: "00:00", input_multiplier: 0.5 }] },
      at("2026-12-28T01:00:00Z")
    );
    expect(match?.inputMultiplier).toBe(0.5);
    expect(match?.outputMultiplier).toBe(1);
  });

  test("skips windows without any multiplier", () => {
    const match = matchTimeBasedPricing(
      {
        time_based_pricing: [
          { start: "00:00", end: "00:00" },
          null as never,
          { start: "00:00", end: "00:00", multiplier: 0.7 },
        ],
      },
      at("2026-12-28T01:00:00Z")
    );
    expect(match?.index).toBe(2);
  });
});

describe("validateTimeBasedPricing", () => {
  test("accepts undefined and valid windows", () => {
    expect(validateTimeBasedPricing(undefined)).toBeNull();
    expect(
      validateTimeBasedPricing([
        { timezone: "Asia/Shanghai", start: "00:30", end: "08:30", days: [1, 2], multiplier: 0.5 },
        { start: "00:00", end: "00:00", cache_read_input_multiplier: 0 },
      ])
    ).toBeNull();
  });

  test("reports the failing entry and field", () => {
    expect(validateTimeBasedPricing({})).toEqual({
      code: "not_array",
      field: "time_based_pricing",
    });
    const cases: Array<[unknown, string]> = [
      ["x", "not_object"],
      [{ start: "x", end: "01:00", multiplier: 1 }, "start"],
      [{ start: "00:00", end: "x", multiplier: 1 }, "end"],
      [{ start: "00:00", end: "01:00", timezone: "Mars/Base", multiplier: 1 }, "timezone"],
      [{ start: "00:00", end: "01:00", days: [0], multiplier: 1 }, "days"],
      [{ start: "00:00", end: "01:00", effective_from: "x", multiplier: 1 }, "effective_from"],
      [{ start: "00:00", end: "01:00", effective_until: "x", multiplier: 1 }, "effective_until"],
      [{ start: "00:00", end: "01:00", multiplier: -1 }, "multiplier"],
      [{ start: "00:00", end: "01:00", output_multiplier: "2" }, "output_multiplier"],
      [{ start: "00:00", end: "01:00" }, "multiplier"],
    ];
    for (const [entry, reason] of cases) {
      expect(validateTimeBasedPricing([entry])).toEqual({
        code: "invalid_entry",
        field: "time_based_pricing",
        index: 0,
        reason,
      });
    }
  });
});

describe("validateLongContextPricingTiers", () => {
  test("accepts undefined and valid tiers", () => {
    expect(validateLongContextPricingTiers(undefined)).toBeNull();
    expect(
      validateLongContextPricingTiers([
        { threshold_tokens: 32000, input_cost_per_token: 0.000001 },
        { threshold_tokens: 128000, scope: "session", input_multiplier: 2 },
      ])
    ).toBeNull();
  });

  test("reports the failing entry and field", () => {
    expect(validateLongContextPricingTiers("x")).toEqual({
      code: "not_array",
      field: "long_context_pricing_tiers",
    });
    const cases: Array<[unknown[], number, string]> = [
      [[null], 0, "not_object"],
      [[{ threshold_tokens: 0, input_multiplier: 2 }], 0, "threshold_tokens"],
      [[{ threshold_tokens: 1.5, input_multiplier: 2 }], 0, "threshold_tokens"],
      [
        [
          { threshold_tokens: 10, input_multiplier: 2 },
          { threshold_tokens: 10, input_multiplier: 3 },
        ],
        1,
        "duplicate_threshold",
      ],
      [[{ threshold_tokens: 10, scope: "forever", input_multiplier: 2 }], 0, "scope"],
      [[{ threshold_tokens: 10, input_cost_per_token: -1 }], 0, "input_cost_per_token"],
      [[{ threshold_tokens: 10 }], 0, "price"],
    ];
    for (const [value, index, reason] of cases) {
      expect(validateLongContextPricingTiers(value)).toEqual({
        code: "invalid_entry",
        field: "long_context_pricing_tiers",
        index,
        reason,
      });
    }
  });
});

describe("hardening", () => {
  const now = at("2026-12-28T01:00:00Z");

  test("a non-string timezone never matches and never throws", () => {
    const window = { start: "00:00", end: "08:00", multiplier: 0.5, timezone: 8 as never };
    expect(isTimeBasedPricingWindowActive(window, now)).toBe(false);
    expect(matchTimeBasedPricing({ time_based_pricing: [window] }, now)).toBeNull();
    expect(validateTimeBasedPricing([window])).toMatchObject({ reason: "timezone" });
  });

  test("trims timezone, start and end consistently", () => {
    expect(isValidTimezone(" Asia/Shanghai ")).toBe(true);
    const match = matchTimeBasedPricing(
      {
        time_based_pricing: [
          { timezone: " UTC ", start: " 00:00 ", end: " 08:00 ", multiplier: 0.5 },
        ],
      },
      now
    );
    expect(match).toMatchObject({ timezone: "UTC", start: "00:00", end: "08:00" });
  });

  test("does not cache invalid timezone names", () => {
    for (let i = 0; i < 600; i += 1) isValidTimezone(`Bad/Zone${i}`);
    expect(isValidTimezone("Europe/Berlin")).toBe(true);
  });

  test("effective instants require an explicit offset and a real calendar date", () => {
    expect(isValidEffectiveInstant("2027-01-01T00:00:00+08:00")).toBe(true);
    expect(isValidEffectiveInstant("2027-01-01T00:00Z")).toBe(true);
    expect(isValidEffectiveInstant(undefined)).toBe(true);
    expect(isValidEffectiveInstant("2027-01-01T00:00:00")).toBe(false);
    expect(isValidEffectiveInstant("2027-02-30T00:00:00Z")).toBe(false);
    expect(isValidEffectiveInstant("1")).toBe(false);
    expect(isValidEffectiveInstant(5)).toBe(false);
  });

  test("an offset instant is interpreted in its own zone", () => {
    const promo = {
      start: "00:00",
      end: "00:00",
      multiplier: 0.5,
      effective_from: "2027-01-01T00:00:00+08:00",
    };
    expect(isTimeBasedPricingWindowActive(promo, at("2026-12-31T15:59:00Z"))).toBe(false);
    expect(isTimeBasedPricingWindowActive(promo, at("2026-12-31T16:00:00Z"))).toBe(true);
  });

  test("a reversed effective range is rejected and never matches", () => {
    const window = {
      start: "00:00",
      end: "00:00",
      multiplier: 0.5,
      effective_from: "2027-02-01T00:00:00Z",
      effective_until: "2027-01-01T00:00:00Z",
    };
    expect(validateTimeBasedPricing([window])).toMatchObject({ reason: "effective_range" });
    expect(isTimeBasedPricingWindowActive(window, at("2027-01-15T00:00:00Z"))).toBe(false);
  });

  test("rejects a non-string label", () => {
    expect(
      validateTimeBasedPricing([{ start: "00:00", end: "01:00", multiplier: 1, label: 3 }])
    ).toMatchObject({ reason: "label" });
  });

  test("handles DST transitions by wall-clock time", () => {
    // America/New_York: 2027-03-14 02:00 跳到 03:00；2027-11-07 02:00 回拨到 01:00
    const night = { timezone: "America/New_York", start: "01:00", end: "03:00", multiplier: 0.5 };
    expect(isTimeBasedPricingWindowActive(night, at("2027-03-14T06:30:00Z"))).toBe(true); // 01:30 EST
    expect(isTimeBasedPricingWindowActive(night, at("2027-03-14T07:30:00Z"))).toBe(false); // 03:30 EDT
    expect(isTimeBasedPricingWindowActive(night, at("2027-11-07T05:30:00Z"))).toBe(true); // 01:30 EDT
    expect(isTimeBasedPricingWindowActive(night, at("2027-11-07T06:30:00Z"))).toBe(true); // 01:30 EST
    expect(isTimeBasedPricingWindowActive(night, at("2027-11-07T08:30:00Z"))).toBe(false); // 03:30 EST
    expect(getZonedDayAndMinutes(at("2027-03-14T07:00:00Z"), "America/New_York")).toEqual({
      isoDay: 7,
      minutes: 180,
    });
  });
});

describe("validateDynamicPricing", () => {
  const base = { input_cost_per_token: 0.000001, output_cost_per_token: 0.000004 };

  test("accepts a complete configuration", () => {
    expect(
      validateDynamicPricing({
        ...base,
        long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 },
        long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 1.5 }],
        time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
      })
    ).toBeNull();
    expect(validateDynamicPricing({})).toBeNull();
  });

  test("rejects a bad legacy single tier", () => {
    expect(
      validateDynamicPricing({ ...base, long_context_pricing: { threshold_tokens: -1 } })
    ).toEqual({
      code: "invalid_entry",
      field: "long_context_pricing",
      index: 0,
      reason: "threshold_tokens",
    });
  });

  test("rejects a tier list threshold that duplicates the legacy tier", () => {
    expect(
      validateDynamicPricing({
        ...base,
        long_context_pricing: { threshold_tokens: 128000, input_multiplier: 2 },
        long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 3 }],
      })
    ).toMatchObject({
      field: "long_context_pricing_tiers",
      index: 0,
      reason: "duplicate_threshold",
    });
  });

  test("rejects multiplier-only tiers without a base price", () => {
    expect(
      validateDynamicPricing({
        long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 2 }],
      })
    ).toMatchObject({ reason: "unresolvable" });
    expect(
      validateDynamicPricing({
        cache_read_input_token_cost: 0.0000001,
        long_context_pricing_tiers: [{ threshold_tokens: 32000, cache_read_input_multiplier: 2 }],
      })
    ).toBeNull();
  });

  test("rejects unsafe or oversized thresholds", () => {
    for (const threshold of [1e21, MAX_LONG_CONTEXT_THRESHOLD_TOKENS + 1]) {
      expect(
        validateLongContextPricingTiers([{ threshold_tokens: threshold, input_cost_per_token: 1 }])
      ).toMatchObject({ reason: "threshold_tokens" });
    }
  });

  test("reports window errors through the combined validator", () => {
    expect(
      validateDynamicPricing({ time_based_pricing: [{ start: "x", end: "01:00", multiplier: 1 }] })
    ).toMatchObject({ field: "time_based_pricing", reason: "start" });
  });

  test("no_base_price ignores provider nodes and tier-only prices", () => {
    const window = [{ timezone: "UTC", start: "00:00", end: "08:00", multiplier: 0.5 }];
    expect(
      validateDynamicPricing({
        pricing: { openai: { input_cost_per_token: 0.000001 } },
        time_based_pricing: window,
      })
    ).toMatchObject({ field: "time_based_pricing", reason: "no_base_price" });
    expect(
      validateDynamicPricing({
        long_context_pricing_tiers: [{ threshold_tokens: 32000, input_cost_per_token: 0.000002 }],
        time_based_pricing: window,
      })
    ).toMatchObject({ reason: "no_base_price" });
    expect(
      validateDynamicPricing({
        long_context_pricing: { threshold_tokens: 32000, input_cost_per_token: 0.000002 },
        time_based_pricing: window,
      })
    ).toMatchObject({ reason: "no_base_price" });
    // 只有平铺长上下文价或无关的价格类字段：普通请求没有基础价
    expect(
      validateDynamicPricing({
        input_cost_per_token_above_200k_tokens: 0.000002,
        custom_rate: 1,
        time_based_pricing: window,
      })
    ).toMatchObject({ reason: "no_base_price" });
    expect(
      validateDynamicPricing({ input_cost_per_request: 0.04, time_based_pricing: window })
    ).toBeNull();
    // 按张计价不是可计费项，不能作为分时基础价
    expect(
      validateDynamicPricing({ output_cost_per_image: 0.04, time_based_pricing: window })
    ).toMatchObject({ reason: "no_base_price" });
    expect(validateDynamicPricing({ ...base, time_based_pricing: window })).toBeNull();
  });

  test("rejects dynamic rules inside provider pricing nodes (never applied to manual prices)", () => {
    expect(
      validateDynamicPricing({
        ...base,
        pricing: {
          "google-vertex": {
            long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 2 }],
          },
        },
      })
    ).toEqual({
      code: "invalid_entry",
      field: "pricing.google-vertex.long_context_pricing_tiers",
      index: 0,
      reason: "provider_scope_unsupported",
    });
    expect(
      validateDynamicPricing({
        ...base,
        pricing: { openai: { time_based_pricing: [] } },
      })
    ).toMatchObject({ field: "pricing.openai.time_based_pricing" });
    expect(
      validateDynamicPricing({
        ...base,
        pricing: {
          openai: { input_cost_per_token: 0.000002, long_context_pricing: null },
          anthropic: { input_cost_per_token: 0.000003 },
          broken: null,
          list: [],
        },
      })
    ).toBeNull();
    expect(validateDynamicPricing({ ...base, pricing: [] })).toBeNull();
  });
});

describe("validateDynamicPricing round 2", () => {
  test("every configured multiplier needs a base or explicit price", () => {
    expect(
      validateDynamicPricing({
        input_cost_per_token: 0.000001,
        long_context_pricing_tiers: [
          { threshold_tokens: 32000, input_multiplier: 2, output_multiplier: 3 },
        ],
      })
    ).toMatchObject({ reason: "unresolvable" });
    expect(
      validateDynamicPricing({
        input_cost_per_token: 0.000001,
        long_context_pricing_tiers: [
          {
            threshold_tokens: 32000,
            input_multiplier: 2,
            output_multiplier: 3,
            output_cost_per_token: 0.00001,
          },
        ],
      })
    ).toBeNull();
  });

  test("time windows require a usable base price", () => {
    const windows = [{ start: "00:00", end: "08:00", multiplier: 0.5 }];
    expect(validateDynamicPricing({ mode: "chat", time_based_pricing: windows })).toEqual({
      code: "invalid_entry",
      field: "time_based_pricing",
      index: 0,
      reason: "no_base_price",
    });
    expect(
      validateDynamicPricing({ input_cost_per_token: 0, time_based_pricing: windows })
    ).toBeNull();
  });
});

describe("round-6 image-only multiplier tiers", () => {
  test("accepts an input_multiplier tier when only an image-token base price exists", () => {
    expect(
      validateDynamicPricing({
        input_cost_per_image_token: 0.000005,
        long_context_pricing_tiers: [{ threshold_tokens: 64000, input_multiplier: 2 }],
      })
    ).toBeNull();
  });
});

describe("round-7 priority-only base prices", () => {
  test("accepts a multiplier tier when only priority base prices exist", () => {
    expect(
      validateDynamicPricing({
        input_cost_per_token_priority: 0.000002,
        output_cost_per_token_priority: 0.000008,
        cache_read_input_token_cost_priority: 0.0000002,
        long_context_pricing_tiers: [
          {
            threshold_tokens: 64000,
            input_multiplier: 2,
            output_multiplier: 2,
            cache_read_input_multiplier: 2,
          },
        ],
      })
    ).toBeNull();
  });
});
