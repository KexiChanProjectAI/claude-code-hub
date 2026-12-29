import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import { Decimal } from "@/lib/utils/currency";
import type { ModelPriceData } from "@/types/model-price";

const tierStore = vi.hoisted(() => ({
  getLongContextSessionTier: vi.fn(
    async (_keyId: number | string, _sessionId: string, _model: string) => null as number | null
  ),
  saveLongContextSessionTier: vi.fn(
    async (
      _keyId: number | string,
      _sessionId: string,
      _model: string,
      t: number,
      _valid?: readonly number[]
    ) => t as number | null
  ),
  /** 字段 -> 生效时刻（测试按需设置；缺省为旧数据，视为一直有效） */
  activationTimes: new Map<string, number>(),
  getLongContextSessionTierField: (model: string, priority: boolean) =>
    priority ? `${model}#priority` : model,
  snapshotLongContextSessionTiers: vi.fn(
    async (_keyId: number | string, _sessionId: string) =>
      new Map<string, Array<{ threshold: number; activatedAt: number | null }>>()
  ),
}));
vi.mock("@/lib/redis/long-context-session-tier", () => ({
  ...tierStore,
  // 按字段逐个委托给单字段 mock，便于用 mockResolvedValueOnce 控制本服务等级字段
  getLongContextSessionTiers: async (
    keyId: number | string,
    sessionId: string,
    fields: readonly string[]
  ) => {
    const values: Array<number | null> = [];
    for (const field of fields) {
      values.push(await tierStore.getLongContextSessionTier(keyId, sessionId, field));
    }
    return values;
  },
  getLongContextSessionTierEntries: async (
    keyId: number | string,
    sessionId: string,
    fields: readonly string[]
  ) => {
    const values: Array<Array<{ threshold: number; activatedAt: number | null }>> = [];
    for (const field of fields) {
      const value = await tierStore.getLongContextSessionTier(keyId, sessionId, field);
      values.push(
        value === null
          ? []
          : [{ threshold: value, activatedAt: tierStore.activationTimes.get(field) ?? null }]
      );
    }
    return values;
  },
  isLongContextSessionTierActive: (
    entry: { activatedAt: number | null },
    asOfMs: number | undefined
  ) => asOfMs === undefined || entry.activatedAt === null || entry.activatedAt <= asOfMs,
}));

const {
  NO_DYNAMIC_PRICING,
  captureAdmissionStickyTiers,
  getBillingCompletedAt,
  isBillableCost,
  markResponseCompletedAt,
  resetPreRequestStickyForTests,
  resolveDynamicPricing,
  settleAdmissionStickyTiers,
  shareAdmissionStickyTiers,
} = await import("@/app/v1/_lib/proxy/dynamic-pricing");

function makeSession(overrides: Record<string, unknown> = {}): ProxySession {
  return {
    sessionId: "sess-1",
    upstreamSessionSeed: "sess-1",
    authState: { key: { id: 7 } },
    ...overrides,
  } as unknown as ProxySession;
}

const PRICE: ModelPriceData = {
  mode: "chat",
  input_cost_per_token: 0.000001,
  output_cost_per_token: 0.000004,
  long_context_pricing_tiers: [
    { threshold_tokens: 32000, input_multiplier: 1.5 },
    { threshold_tokens: 128000, scope: "session", input_multiplier: 2 },
  ],
  time_based_pricing: [
    { timezone: "Asia/Shanghai", start: "00:30", end: "08:30", multiplier: 0.5 },
  ],
};

const resolved = (priceData: ModelPriceData = PRICE) => ({
  resolvedModelName: "deepseek-chat",
  resolvedPricingProviderKey: "deepseek",
  priceData,
});

describe("billing completion time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T17:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("fixes the billing time on first use and reuses it for the request", () => {
    const session = makeSession();
    const first = getBillingCompletedAt(session);
    vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
    expect(getBillingCompletedAt(session)).toBe(first);
    expect(getBillingCompletedAt(makeSession()).toISOString()).toBe("2026-12-28T12:00:00.000Z");
  });

  test("prefers the recorded response completion time and keeps the first one", () => {
    const session = makeSession();
    markResponseCompletedAt(session, Date.parse("2026-12-28T00:29:59Z"));
    markResponseCompletedAt(session, new Date("2026-12-28T05:00:00Z"));
    markResponseCompletedAt(makeSession(), Number.NaN);
    vi.setSystemTime(new Date("2026-12-28T01:00:00Z"));
    expect(getBillingCompletedAt(session).toISOString()).toBe("2026-12-28T00:29:59.000Z");
  });

  test("ignores zero, negative and non-finite completion times", () => {
    const session = makeSession();
    markResponseCompletedAt(session, 0);
    markResponseCompletedAt(session, -5);
    markResponseCompletedAt(session, Number.POSITIVE_INFINITY);
    markResponseCompletedAt(session, new Date(0));
    markResponseCompletedAt(session, new Date(Number.NaN));
    markResponseCompletedAt(session, Date.parse("2026-12-28T00:10:00Z"));
    expect(getBillingCompletedAt(session).toISOString()).toBe("2026-12-28T00:10:00.000Z");
  });

  test("defaults the completion time to now", () => {
    const session = makeSession();
    markResponseCompletedAt(session);
    vi.setSystemTime(new Date("2026-12-29T00:00:00Z"));
    expect(getBillingCompletedAt(session).toISOString()).toBe("2026-12-27T17:00:00.000Z");
  });
});

describe("resolveDynamicPricing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // 上海时间 2026-12-28 01:00（夜间时段内）
    vi.setSystemTime(new Date("2026-12-27T17:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("matches the time window and a request-scoped tier without Redis writes", async () => {
    const result = await resolveDynamicPricing(makeSession(), { input_tokens: 40000 }, resolved());
    expect(result.timeBasedPricing?.inputMultiplier).toBe(0.5);
    expect(result.longContextMatch?.thresholdTokens).toBe(32000);
    expect(result.longContextPricing?.inputCostPerToken).toBeCloseTo(0.0000015, 12);
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledWith(7, "sess-1", "deepseek-chat");
    expect(tierStore.saveLongContextSessionTier).not.toHaveBeenCalled();
  });

  test("records a session-scoped tier when the request crosses it", async () => {
    await resolveDynamicPricing(makeSession(), { input_tokens: 150000 }, resolved());
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      128000,
      [128000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("records the lower session tier even when a higher request tier bills the request", async () => {
    const price: ModelPriceData = {
      ...PRICE,
      long_context_pricing_tiers: [
        { threshold_tokens: 32000, scope: "session", input_multiplier: 2 },
        { threshold_tokens: 128000, input_multiplier: 3 },
      ],
    };
    const result = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 150000 },
      resolved(price)
    );
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      32000,
      [32000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("applies a sticky session tier to a small later request and renews it", async () => {
    tierStore.getLongContextSessionTier.mockResolvedValueOnce(128000);
    const result = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved());
    expect(result.longContextMatch?.sticky).toBe(true);
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      128000,
      [128000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("uses the higher tier a concurrent request already stored", async () => {
    const price: ModelPriceData = {
      ...PRICE,
      long_context_pricing_tiers: [
        { threshold_tokens: 32000, scope: "session", input_multiplier: 2 },
        { threshold_tokens: 128000, scope: "session", input_multiplier: 3 },
      ],
    };
    tierStore.saveLongContextSessionTier.mockResolvedValueOnce(128000);
    const result = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 40000 },
      resolved(price)
    );
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);
    expect(result.longContextMatch?.sticky).toBe(true);
  });

  test("falls back to the upstream session seed for shadow sessions", async () => {
    await resolveDynamicPricing(
      makeSession({ sessionId: null, upstreamSessionSeed: "seed-9" }),
      { input_tokens: 10 },
      resolved()
    );
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledWith(7, "seed-9", "deepseek-chat");
  });

  test("skips Redis without session tiers, a session id, or an API key", async () => {
    const requestOnly: ModelPriceData = {
      ...PRICE,
      long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 1.5 }],
    };
    await resolveDynamicPricing(makeSession(), { input_tokens: 40000 }, resolved(requestOnly));
    await resolveDynamicPricing(
      makeSession({ sessionId: null, upstreamSessionSeed: null }),
      { input_tokens: 200000 },
      resolved()
    );
    await resolveDynamicPricing(
      makeSession({ authState: null }),
      { input_tokens: 200000 },
      resolved()
    );
    expect(tierStore.getLongContextSessionTier).not.toHaveBeenCalled();
    expect(tierStore.saveLongContextSessionTier).not.toHaveBeenCalled();
  });

  test("returns no tier and no window when the price has none", async () => {
    vi.setSystemTime(new Date("2026-12-28T06:00:00Z")); // 上海 14:00
    const result = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 999999 },
      resolved({ mode: "chat", input_cost_per_token: 0.000001 })
    );
    expect(result.longContextMatch).toBeNull();
    expect(result.timeBasedPricing).toBeNull();
  });

  test("resolves once per session, model and input size", async () => {
    const session = makeSession();
    const a = resolveDynamicPricing(session, { input_tokens: 150000 }, resolved());
    const b = resolveDynamicPricing(session, { input_tokens: 150000 }, resolved());
    expect(a).toBe(b);
    await a;
    // 每次解析读取普通与 priority 两个字段
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledTimes(2);

    await resolveDynamicPricing(session, { input_tokens: 150001 }, resolved());
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledTimes(4);
  });

  test("an explicit completion time is recorded for the session", async () => {
    const session = makeSession();
    const result = await resolveDynamicPricing(session, { input_tokens: 10 }, resolved(), {
      completedAt: new Date("2026-12-28T06:00:00Z"), // 上海 14:00，夜间窗口外
    });
    expect(result.timeBasedPricing).toBeNull();
    expect(getBillingCompletedAt(session).toISOString()).toBe("2026-12-28T06:00:00.000Z");
  });

  test("hedge losers use their own completion time and never write the session tier", async () => {
    const shared = makeSession();
    const loser = await resolveDynamicPricing(shared, { input_tokens: 150000 }, resolved(), {
      hedgeLoser: true,
      completedAt: new Date("2026-12-28T06:00:00Z"),
    });
    expect(loser.timeBasedPricing).toBeNull();
    expect(loser.billedAt.toISOString()).toBe("2026-12-28T06:00:00.000Z");
    expect(tierStore.saveLongContextSessionTier).not.toHaveBeenCalled();
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledTimes(2);

    // 胜者的计费时刻不受落败者影响
    const winner = await resolveDynamicPricing(shared, { input_tokens: 150000 }, resolved());
    expect(winner.timeBasedPricing?.inputMultiplier).toBe(0.5);
    expect(winner.billedAt.toISOString()).toBe("2026-12-27T17:00:00.000Z");
  });

  test("hedge losers use the tier recorded before this request's winner wrote", async () => {
    const winnerSession = makeSession({ messageContext: { id: 42 } });
    await resolveDynamicPricing(winnerSession, { input_tokens: 150000 }, resolved());
    // 胜者按普通与 priority 两种服务等级各记录一次
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledTimes(2);

    // 胜者写入后 Redis 已是 128000；同一请求的落败者仍按写入前（无档位）计费
    tierStore.getLongContextSessionTier.mockResolvedValue(128000);
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 42,
    });
    expect(loser.longContextMatch).toBeNull();

    // 其他请求的落败者没有快照，读 Redis
    const other = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 43,
    });
    expect(other.longContextMatch?.sticky).toBe(true);
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
  });

  test("priority and regular requests resolve separately", async () => {
    const session = makeSession();
    const a = resolveDynamicPricing(session, { input_tokens: 10 }, resolved());
    const b = resolveDynamicPricing(session, { input_tokens: 10 }, resolved(), {
      priorityServiceTierApplied: true,
    });
    expect(a).not.toBe(b);
    await Promise.all([a, b]);
  });

  test("hedge losers without a completion time use now", async () => {
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 10 }, resolved(), {
      hedgeLoser: true,
    });
    expect(loser.billedAt.toISOString()).toBe("2026-12-27T17:00:00.000Z");
  });
});

describe("admission sticky snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
  });

  test("keeps the admission tier when the Redis record expired during the request", async () => {
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt: null }]]])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    expect(tierStore.snapshotLongContextSessionTiers.mock.calls[0]?.slice(0, 2)).toEqual([
      7,
      "sess-1",
    ]);
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved());
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);
    expect(result.longContextMatch?.sticky).toBe(true);
    // 重新写回 Redis，后续请求继续沿用
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      128000,
      [128000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("ignores an admission tier that is no longer configured", async () => {
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 64000, activatedAt: null }]]])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved());
    expect(result.longContextMatch).toBeNull();
    expect(tierStore.saveLongContextSessionTier).not.toHaveBeenCalled();
  });

  test("takes the higher of the stored and admission tiers", async () => {
    const price: ModelPriceData = {
      ...PRICE,
      long_context_pricing_tiers: [
        { threshold_tokens: 64000, scope: "session", input_multiplier: 1.5 },
        { threshold_tokens: 128000, scope: "session", input_multiplier: 2 },
      ],
    };
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 64000, activatedAt: null }]]])
    );
    tierStore.getLongContextSessionTier.mockResolvedValueOnce(128000);
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved(price));
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);

    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt: null }]]])
    );
    tierStore.getLongContextSessionTier.mockResolvedValueOnce(64000);
    const other = makeSession();
    captureAdmissionStickyTiers(other, 7, "sess-1");
    const second = await resolveDynamicPricing(other, { input_tokens: 1000 }, resolved(price));
    expect(second.longContextMatch?.thresholdTokens).toBe(128000);
  });

  test("ignores a snapshot taken for a different session identity", async () => {
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt: null }]]])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "other-session");
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved());
    expect(result.longContextMatch).toBeNull();
  });

  test("a failed snapshot behaves like an empty one", async () => {
    tierStore.snapshotLongContextSessionTiers.mockRejectedValueOnce(new Error("boom"));
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved());
    expect(result.longContextMatch).toBeNull();
  });
});

describe("round-4 sticky tier semantics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
    tierStore.getLongContextSessionTier.mockReset();
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
  });

  const MIXED: ModelPriceData = {
    mode: "chat",
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000004,
    input_cost_per_token_priority: 0.000002,
    long_context_pricing_tiers: [
      { threshold_tokens: 32000, scope: "session", input_multiplier: 2 },
      // 仅 priority 请求可解析的档位
      { threshold_tokens: 64000, scope: "session", input_cost_per_token_priority: 0.00001 },
    ],
  };

  test("regular and priority tiers are stored in separate fields", async () => {
    await resolveDynamicPricing(makeSession(), { input_tokens: 70000 }, resolved(MIXED), {
      priorityServiceTierApplied: true,
    });
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat#priority",
      64000,
      [32000, 64000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
    // 越过的公共档位同时记入普通字段：之后的普通请求沿用 32K
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      32000,
      [32000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("hedge losers on a different service tier use the pre-write snapshot of both fields", async () => {
    const winner = makeSession({ messageContext: { id: 4242 } });
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 32000 : null
    );
    await resolveDynamicPricing(winner, { input_tokens: 70000 }, resolved(MIXED), {
      priorityServiceTierApplied: true,
    });
    // 胜者写入后 Redis 中 priority 字段为 64000；落败者（普通）只看写入前的值
    tierStore.getLongContextSessionTier.mockImplementation(async () => 64000);
    const loser = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 1000 },
      resolved(MIXED),
      {
        hedgeLoser: true,
        messageRequestId: 4242,
      }
    );
    expect(loser.longContextMatch?.thresholdTokens).toBe(32000);
    const priorityLoser = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 1000 },
      resolved(MIXED),
      { hedgeLoser: true, messageRequestId: 4242, priorityServiceTierApplied: true }
    );
    expect(priorityLoser.longContextMatch?.thresholdTokens).toBe(32000);
  });

  test("a priority-only tier stored for the session does not erase the regular tier", async () => {
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 32000 : field === "deepseek-chat#priority" ? 64000 : null
    );
    const result = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 1000 },
      resolved(MIXED)
    );
    expect(result.longContextMatch?.thresholdTokens).toBe(32000);
    expect(result.longContextMatch?.sticky).toBe(true);
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      32000,
      [32000],
      undefined,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("a tier earned by a regular request also applies to priority requests", async () => {
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 32000 : null
    );
    const result = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 1000 },
      resolved(MIXED),
      { priorityServiceTierApplied: true }
    );
    expect(result.longContextMatch?.thresholdTokens).toBe(32000);
  });

  test("a stale removed tier in Redis does not mask a valid admission tier", async () => {
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 500000 : null
    );
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt: null }]]])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    const result = await resolveDynamicPricing(session, { input_tokens: 1000 }, resolved());
    expect(result.longContextMatch?.thresholdTokens).toBe(128000);
  });

  test("passes the request admission time so a terminated session is not rewritten", async () => {
    await resolveDynamicPricing(
      makeSession({ startTime: 1_700_000_000_000 }),
      { input_tokens: 150000 },
      resolved()
    );
    expect(tierStore.saveLongContextSessionTier).toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat",
      128000,
      [128000],
      1_700_000_000_000,
      expect.any(Number),
      expect.any(Array),
      expect.any(Array)
    );
  });

  test("the admission snapshot survives edge serialization and is shared with shadows", async () => {
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt: null }]]])
    );
    const original = makeSession();
    captureAdmissionStickyTiers(original, 7, "sess-1");
    // 影子会话在快照完成前创建
    const shadow = makeSession({ sessionId: null });
    shareAdmissionStickyTiers(original, shadow);
    await settleAdmissionStickyTiers(original);
    expect(original.admissionStickyTiers).toEqual({
      keyId: 7,
      sessionId: "sess-1",
      tiers: [["deepseek-chat", 128000, null]],
    });
    // edge complete 在另一个 worker 上从持久化字段重建会话
    const rebuilt = makeSession({ admissionStickyTiers: original.admissionStickyTiers });
    const fromEdge = await resolveDynamicPricing(rebuilt, { input_tokens: 1000 }, resolved());
    expect(fromEdge.longContextMatch?.thresholdTokens).toBe(128000);
    const fromShadow = await resolveDynamicPricing(shadow, { input_tokens: 1000 }, resolved());
    expect(fromShadow.longContextMatch?.thresholdTokens).toBe(128000);
    // 快照已完成后再共享：直接复制
    const lateShadow = makeSession();
    shareAdmissionStickyTiers(original, lateShadow);
    expect(lateShadow.admissionStickyTiers).toEqual(original.admissionStickyTiers);
    await settleAdmissionStickyTiers(makeSession());
  });

  test("records the flat long-context threshold and request fee for auditing", async () => {
    const price: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      input_cost_per_request: 0.01,
      input_cost_per_token_above_200k_tokens: 0.000002,
    };
    const flat = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 250000 },
      resolved(price)
    );
    expect(flat.flatLongContextThresholdTokens).toBe(200000);
    expect(flat.requestFeeApplied).toBe(true);
    const below = await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 1000 },
      resolved(price)
    );
    expect(below.flatLongContextThresholdTokens).toBeNull();
  });
});

describe("hedge loser pre-request snapshot expiry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T17:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("expires the snapshot after 30 minutes and falls back to Redis", async () => {
    const winner = makeSession({ messageContext: { id: 991 } });
    await resolveDynamicPricing(winner, { input_tokens: 150000 }, resolved());
    // 胜者写入前读到的是 null；落败者在有效期内沿用 null
    tierStore.getLongContextSessionTier.mockResolvedValue(128000);
    const early = await resolveDynamicPricing(makeSession(), { input_tokens: 1000 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 991,
    });
    expect(early.longContextMatch).toBeNull();

    vi.setSystemTime(new Date("2026-12-27T17:31:00Z"));
    const late = await resolveDynamicPricing(makeSession(), { input_tokens: 1000 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 991,
    });
    expect(late.longContextMatch?.thresholdTokens).toBe(128000);
    tierStore.getLongContextSessionTier.mockReset();
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
  });

  test("prunes expired snapshots when new requests are recorded", async () => {
    await resolveDynamicPricing(
      makeSession({ messageContext: { id: 1 } }),
      { input_tokens: 150000 },
      resolved()
    );
    vi.setSystemTime(new Date("2026-12-27T18:00:00Z"));
    await resolveDynamicPricing(
      makeSession({ messageContext: { id: 2 } }),
      { input_tokens: 150000 },
      resolved()
    );
    tierStore.getLongContextSessionTier.mockResolvedValueOnce(128000);
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 1000 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 1,
    });
    expect(loser.longContextMatch?.thresholdTokens).toBe(128000);
  });
});

const FREE_WINDOW = {
  index: 0,
  label: null,
  timezone: "UTC",
  start: "00:00",
  end: "00:00",
  inputMultiplier: 0,
  outputMultiplier: 0,
  cacheCreationMultiplier: 0,
  cacheReadMultiplier: 0,
};

describe("isBillableCost", () => {
  const usage = { input_tokens: 10, output_tokens: 5 };

  test("bills positive costs and zero costs produced by dynamic pricing only", () => {
    expect(isBillableCost(new Decimal(0.1), null, usage)).toBe(true);
    expect(isBillableCost(new Decimal(0), null, usage)).toBe(false);
    expect(isBillableCost(new Decimal(0), NO_DYNAMIC_PRICING, usage)).toBe(false);
    expect(
      isBillableCost(
        new Decimal(0),
        { ...NO_DYNAMIC_PRICING, timeBasedPricing: FREE_WINDOW },
        usage
      )
    ).toBe(true);
    expect(
      isBillableCost(
        new Decimal(0),
        {
          ...NO_DYNAMIC_PRICING,
          longContextPricing: {
            thresholdTokens: 10,
            scope: "request",
            inputCostPerToken: 0,
            outputCostPerToken: 0,
          },
        },
        usage
      )
    ).toBe(true);
    expect(isBillableCost(new Decimal(-1), NO_DYNAMIC_PRICING, usage)).toBe(false);
    expect(
      isBillableCost(new Decimal(0), { ...NO_DYNAMIC_PRICING, timeBasedPricing: FREE_WINDOW }, null)
    ).toBe(false);
  });

  test("does not bill a zero cost when a rule only zeroes buckets the request did not use", () => {
    // 只有缓存读取免费，但请求没有缓存读取：零费用来自基础价缺失
    const cacheReadFree = {
      ...NO_DYNAMIC_PRICING,
      timeBasedPricing: { ...FREE_WINDOW, inputMultiplier: 1, outputMultiplier: 1 },
    };
    expect(isBillableCost(new Decimal(0), cacheReadFree, usage)).toBe(false);
    expect(isBillableCost(new Decimal(0), cacheReadFree, { cache_read_input_tokens: 100 })).toBe(
      true
    );
    // 输入免费但输出未被置 0
    const inputFreeTier = {
      ...NO_DYNAMIC_PRICING,
      longContextPricing: { thresholdTokens: 10, scope: "request" as const, inputCostPerToken: 0 },
    };
    expect(isBillableCost(new Decimal(0), inputFreeTier, usage)).toBe(false);
    expect(isBillableCost(new Decimal(0), inputFreeTier, { input_tokens: 10 })).toBe(true);
    expect(isBillableCost(new Decimal(0), inputFreeTier, {})).toBe(false);
  });

  test("prefers the evidence recorded by calculateRequestCost", async () => {
    const { calculateRequestCost } = await import("@/lib/utils/cost-calculation");
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0,
      output_cost_per_token: 0.000002,
    };
    const window = { ...FREE_WINDOW, inputMultiplier: 1, cacheReadMultiplier: 1 };
    const dp = { ...NO_DYNAMIC_PRICING, timeBasedPricing: window };
    const usage = { input_tokens: 1000, output_tokens: 500 };
    const cost = calculateRequestCost(usage, priceData, { timeBasedPricing: window });
    // 输入显式免费 + 窗口把输出置 0：算出来的 0
    expect(isBillableCost(cost, dp, usage)).toBe(true);
    const missing = calculateRequestCost(
      usage,
      { mode: "chat", output_cost_per_token: 0.000002 },
      {
        timeBasedPricing: window,
      }
    );
    expect(isBillableCost(missing, dp, usage)).toBe(false);
  });

  test("a per-request fee zeroed by a free window is billable as zero", () => {
    const feeWindow = {
      ...NO_DYNAMIC_PRICING,
      requestFeeApplied: true,
      timeBasedPricing: FREE_WINDOW,
    };
    expect(isBillableCost(new Decimal(0), feeWindow, { input_tokens: 0, output_tokens: 0 })).toBe(
      true
    );
    expect(
      isBillableCost(
        new Decimal(0),
        { ...feeWindow, timeBasedPricing: { ...FREE_WINDOW, inputMultiplier: 1 } },
        { input_tokens: 0 }
      )
    ).toBe(false);
  });

  test("partial split cache creation follows the billing split", () => {
    const tier1hFree = {
      ...NO_DYNAMIC_PRICING,
      longContextPricing: {
        thresholdTokens: 10,
        scope: "request" as const,
        cacheCreationInputTokenCost: 0.1,
        cacheCreationInputTokenCostAbove1hr: 0,
      },
    };
    // 汇总 1000，5m 明细 0：剩余 1000 按 cache_ttl = 1h 归入 1h 桶
    expect(
      isBillableCost(new Decimal(0), tier1hFree, {
        cache_creation_input_tokens: 1000,
        cache_creation_5m_input_tokens: 0,
        cache_ttl: "1h",
      })
    ).toBe(true);
  });

  test("routes cache creation tokens to the 5m and 1h buckets", () => {
    const tier5mFree = {
      ...NO_DYNAMIC_PRICING,
      longContextPricing: {
        thresholdTokens: 10,
        scope: "request" as const,
        cacheCreationInputTokenCost: 0,
        cacheCreationInputTokenCostAbove1hr: 0.1,
      },
    };
    expect(isBillableCost(new Decimal(0), tier5mFree, { cache_creation_input_tokens: 100 })).toBe(
      true
    );
    expect(
      isBillableCost(new Decimal(0), tier5mFree, {
        cache_creation_input_tokens: 100,
        cache_ttl: "1h",
      })
    ).toBe(false);
    expect(
      isBillableCost(new Decimal(0), tier5mFree, {
        cache_creation_input_tokens: 100,
        cache_creation_1h_input_tokens: 40,
      })
    ).toBe(false);
    expect(
      isBillableCost(new Decimal(0), tier5mFree, {
        cache_creation_input_tokens: 100,
        cache_creation_5m_input_tokens: 100,
      })
    ).toBe(true);
    const windowCacheFree = {
      ...NO_DYNAMIC_PRICING,
      timeBasedPricing: {
        ...FREE_WINDOW,
        inputMultiplier: 1,
        outputMultiplier: 1,
        cacheReadMultiplier: 1,
      },
    };
    expect(
      isBillableCost(new Decimal(0), windowCacheFree, {
        cache_creation_input_tokens: 100,
        cache_ttl: "1h",
      })
    ).toBe(true);
  });

  test("does not bill a zero cost when no rule contains zero", () => {
    expect(
      isBillableCost(
        new Decimal(0),
        {
          ...NO_DYNAMIC_PRICING,
          timeBasedPricing: {
            ...FREE_WINDOW,
            inputMultiplier: 0.5,
            outputMultiplier: 0.5,
            cacheCreationMultiplier: 0.5,
            cacheReadMultiplier: 0.5,
          },
          longContextPricing: { thresholdTokens: 10, scope: "request", inputCostPerToken: 0.1 },
        },
        usage
      )
    ).toBe(false);
  });
});

describe("round-7 activation-time filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
    tierStore.activationTimes.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T17:00:00Z"));
  });
  afterEach(() => {
    tierStore.activationTimes.clear();
    tierStore.getLongContextSessionTier.mockReset();
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
    vi.useRealTimers();
  });

  test("a tier activated after the request completed is not inherited", async () => {
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:05Z"));
    const early = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:01Z"),
    });
    expect(early.longContextMatch).toBeNull();
    const late = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:06Z"),
    });
    expect(late.longContextMatch?.thresholdTokens).toBe(128000);
  });

  test("hedge losers filter the pre-winner snapshot by their own completion time", async () => {
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:02Z"));
    const winner = makeSession({ messageContext: { id: 7001 } });
    const won = await resolveDynamicPricing(winner, { input_tokens: 100 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:03Z"),
    });
    expect(won.longContextMatch?.thresholdTokens).toBe(128000);
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 7001,
      completedAt: new Date("2026-12-27T17:00:01Z"),
    });
    expect(loser.longContextMatch).toBeNull();
  });

  test("admission snapshot entries are filtered by activation time", async () => {
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([
        ["deepseek-chat", [{ threshold: 128000, activatedAt: Date.parse("2026-12-27T17:00:05Z") }]],
      ])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    await settleAdmissionStickyTiers(session);
    expect(session.admissionStickyTiers?.tiers).toEqual([
      ["deepseek-chat", 128000, Date.parse("2026-12-27T17:00:05Z")],
    ]);
    const result = await resolveDynamicPricing(session, { input_tokens: 100 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:01Z"),
    });
    expect(result.longContextMatch).toBeNull();
  });

  test("passes every crossed session threshold, and none for sticky renewals", async () => {
    const twoTiers = resolved({
      ...PRICE,
      long_context_pricing_tiers: [
        { threshold_tokens: 64000, scope: "session", input_multiplier: 1.5 },
        { threshold_tokens: 128000, scope: "session", input_multiplier: 2 },
      ],
    });
    await resolveDynamicPricing(makeSession(), { input_tokens: 150000 }, twoTiers);
    const crossing = tierStore.saveLongContextSessionTier.mock.calls.find(
      (call) => call[2] === "deepseek-chat"
    ) as unknown[];
    expect(crossing[7]).toEqual([64000, 128000]);

    vi.clearAllMocks();
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, twoTiers);
    const renewal = tierStore.saveLongContextSessionTier.mock.calls.find(
      (call) => call[2] === "deepseek-chat"
    ) as unknown[];
    expect(renewal[3]).toBe(128000);
    expect(renewal[7]).toEqual([]);
  });
});

describe("round-8 identity, hedge merge and activation restore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
    tierStore.activationTimes.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T17:00:00Z"));
  });
  afterEach(() => {
    tierStore.activationTimes.clear();
    tierStore.getLongContextSessionTier.mockReset();
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
    vi.useRealTimers();
  });

  test("aliases resolving to the same price record share the session tier field", async () => {
    await resolveDynamicPricing(
      makeSession(),
      { input_tokens: 100 },
      {
        ...resolved(),
        resolvedModelName: "deepseek-chat-latest",
        billingModelName: "deepseek-chat",
      }
    );
    expect(tierStore.getLongContextSessionTier).toHaveBeenCalledWith(7, "sess-1", "deepseek-chat");
    expect(tierStore.getLongContextSessionTier).not.toHaveBeenCalledWith(
      7,
      "sess-1",
      "deepseek-chat-latest"
    );
  });

  test("hedge losers see tiers other requests activated after the winner settled", async () => {
    const winner = makeSession({ messageContext: { id: 8001 } });
    await resolveDynamicPricing(winner, { input_tokens: 100 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:00Z"),
    });
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:05Z"));
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 8001,
      completedAt: new Date("2026-12-27T17:00:10Z"),
    });
    expect(loser.longContextMatch?.thresholdTokens).toBe(128000);
  });

  test("hedge losers still exclude the tier their own winner crossed", async () => {
    const winner = makeSession({ messageContext: { id: 8002 } });
    await resolveDynamicPricing(winner, { input_tokens: 150000 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:00Z"),
    });
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:00Z"));
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 8002,
      completedAt: new Date("2026-12-27T17:00:10Z"),
    });
    expect(loser.longContextMatch).toBeNull();
  });

  test("restoring an expired tier from the admission snapshot carries its activation time", async () => {
    const activatedAt = Date.parse("2026-12-27T16:00:00Z");
    tierStore.snapshotLongContextSessionTiers.mockResolvedValueOnce(
      new Map([["deepseek-chat", [{ threshold: 128000, activatedAt }]]])
    );
    const session = makeSession();
    captureAdmissionStickyTiers(session, 7, "sess-1");
    await settleAdmissionStickyTiers(session);
    await resolveDynamicPricing(session, { input_tokens: 100 }, resolved());
    const save = tierStore.saveLongContextSessionTier.mock.calls.find(
      (call) => call[2] === "deepseek-chat"
    ) as unknown[];
    expect(save[3]).toBe(128000);
    expect(save[7]).toEqual([]);
    expect(save[8]).toEqual([[128000, activatedAt]]);
  });
});

describe("round-8 hedge loser vs winner-lowered activation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreRequestStickyForTests();
    tierStore.activationTimes.clear();
  });
  afterEach(() => {
    tierStore.activationTimes.clear();
    tierStore.getLongContextSessionTier.mockReset();
    tierStore.getLongContextSessionTier.mockResolvedValue(null);
  });

  test("a winner moving an existing activation earlier does not leak to its loser", async () => {
    // another request crossed 128K at 17:00:05; this request's winner crossed it at 17:00:02
    tierStore.getLongContextSessionTier.mockImplementation(async (_k, _s, field) =>
      field === "deepseek-chat" ? 128000 : null
    );
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:05Z"));
    const winner = makeSession({ messageContext: { id: 8101 } });
    await resolveDynamicPricing(winner, { input_tokens: 150000 }, resolved(), {
      completedAt: new Date("2026-12-27T17:00:02Z"),
    });
    tierStore.activationTimes.set("deepseek-chat", Date.parse("2026-12-27T17:00:02Z"));
    const loser = await resolveDynamicPricing(makeSession(), { input_tokens: 100 }, resolved(), {
      hedgeLoser: true,
      messageRequestId: 8101,
      completedAt: new Date("2026-12-27T17:00:03Z"),
    });
    expect(loser.longContextMatch).toBeNull();
  });
});
