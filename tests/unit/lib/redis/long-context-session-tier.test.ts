import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({
  hashes: new Map<string, Map<string, string>>(),
  strings: new Map<string, string>(),
  ttls: new Map<string, number>(),
  client: null as unknown,
  fail: false,
}));

/** 内存版 redis：hget + 用 JS 模拟 SAVE_MAX_SCRIPT 的语义 */
function makeClient() {
  return {
    expire: vi.fn(async (key: string, ttl: number) => {
      if (state.fail) throw new Error("down");
      state.ttls.set(key, ttl);
      return 1;
    }),
    hgetall: vi.fn(async (key: string) => {
      if (state.fail) throw new Error("down");
      return Object.fromEntries(state.hashes.get(key) ?? new Map<string, string>());
    }),
    get: vi.fn(async (key: string) => {
      if (state.fail) throw new Error("down");
      return state.strings.get(key) ?? null;
    }),
    hmget: vi.fn(async (key: string, ...fields: string[]) => {
      if (state.fail) throw new Error("down");
      return fields.map((field) => state.hashes.get(key)?.get(field) ?? null);
    }),
    hget: vi.fn(async (key: string, field: string) => {
      if (state.fail) throw new Error("down");
      return state.hashes.get(key)?.get(field) ?? null;
    }),
    eval: vi.fn(
      async (
        _script: string,
        _n: number,
        key: string,
        tombstoneKey: string,
        field: string,
        value: string,
        ttl: string,
        valid: string,
        admittedAt: string,
        billedAt = "",
        crossed = "",
        known = ""
      ) => {
        if (state.fail) throw new Error("down");
        const hash = state.hashes.get(key) ?? new Map<string, string>();
        const stored = Number(hash.get(field) ?? "0");
        const current = valid.split(",").map(Number).includes(stored) ? stored : 0;
        const next = Math.max(current, Number(value));
        const terminatedAt = state.strings.get(tombstoneKey);
        if (terminatedAt && (admittedAt === "" || Number(terminatedAt) >= Number(admittedAt))) {
          return String(Number(value));
        }
        hash.set(field, String(next));
        const sep = "|activated:";
        if (billedAt !== "") {
          for (const threshold of crossed.split(",").filter(Boolean)) {
            const crossedField = `${field}${sep}${threshold}`;
            const previous = hash.get(crossedField);
            if (previous === undefined || Number(billedAt) < Number(previous)) {
              hash.set(crossedField, billedAt);
            }
          }
          for (const pair of known.split(",").filter(Boolean)) {
            const [threshold, activatedAt] = pair.split(":");
            const knownField = `${field}${sep}${threshold}`;
            const previous = hash.get(knownField);
            if (previous === undefined || Number(activatedAt) < Number(previous)) {
              hash.set(knownField, activatedAt);
            }
          }
        }
        state.hashes.set(key, hash);
        state.ttls.set(key, Number(ttl));
        if (billedAt === "") return String(next);
        let result = Number(value);
        for (const threshold of valid.split(",").filter(Boolean)) {
          const t = Number(threshold);
          if (t <= result) continue;
          const activatedAt = hash.get(`${field}${sep}${threshold}`);
          if (activatedAt !== undefined) {
            if (Number(activatedAt) <= Number(billedAt)) result = t;
          } else if (t === next) {
            result = t;
          }
        }
        return String(result);
      }
    ),
  };
}

vi.mock("server-only", () => ({}));
vi.mock("@/lib/redis/client", () => ({
  getRedisClient: () => state.client,
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const {
  appendLongContextSessionTierTermination,
  getLongContextSessionTier,
  getLongContextSessionTierTombstoneKey,
  getLongContextSessionTierField,
  getLongContextSessionTierActivationField,
  getLongContextSessionTierCandidates,
  getLongContextSessionTierEntries,
  getLongContextSessionTierKey,
  getLongContextSessionTiers,
  getSessionTtlSeconds,
  isLongContextSessionTierActive,
  saveLongContextSessionTier,
  snapshotLongContextSessionTiers,
  touchLongContextSessionTier,
} = await import("@/lib/redis/long-context-session-tier");

describe("long-context session tier store", () => {
  const originalTtl = process.env.SESSION_TTL;
  const originalRateLimit = process.env.ENABLE_RATE_LIMIT;

  beforeEach(() => {
    state.hashes.clear();
    state.strings.clear();
    state.ttls.clear();
    state.fail = false;
    state.client = makeClient();
  });

  afterEach(() => {
    if (originalTtl === undefined) delete process.env.SESSION_TTL;
    else process.env.SESSION_TTL = originalTtl;
    if (originalRateLimit === undefined) delete process.env.ENABLE_RATE_LIMIT;
    else process.env.ENABLE_RATE_LIMIT = originalRateLimit;
  });

  test("keys include the API key id so equal client session ids do not collide", () => {
    expect(getLongContextSessionTierKey(1, "s")).toBe("long_context_tier:{1:s}");
    expect(getLongContextSessionTierKey(2, "s")).not.toBe(getLongContextSessionTierKey(1, "s"));
  });

  test("saves, reads back and isolates by key, session and model", async () => {
    await saveLongContextSessionTier(1, "s", "m", 128000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(128000);
    expect(await getLongContextSessionTier(2, "s", "m")).toBeNull();
    expect(await getLongContextSessionTier(1, "s", "other")).toBeNull();
  });

  test("keeps the highest threshold when a lower one is written later", async () => {
    const valid = [32000, 512000];
    expect(await saveLongContextSessionTier(1, "s", "m", 512000, valid)).toBe(512000);
    expect(await saveLongContextSessionTier(1, "s", "m", 32000, valid)).toBe(512000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(512000);
  });

  test("renews the TTL with SESSION_TTL and falls back to 300", async () => {
    process.env.SESSION_TTL = "900";
    await saveLongContextSessionTier(1, "s", "m", 10);
    expect(state.ttls.get("long_context_tier:{1:s}")).toBe(900);
    process.env.SESSION_TTL = "nope";
    expect(getSessionTtlSeconds()).toBe(300);
    delete process.env.SESSION_TTL;
    expect(getSessionTtlSeconds()).toBe(300);
  });

  test("ignores malformed stored values", async () => {
    state.hashes.set("long_context_tier:{1:s}", new Map([["m", "1e+21"]]));
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
    state.hashes.set("long_context_tier:{1:s}", new Map([["m", "0"]]));
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
  });

  test("fails open when Redis is unavailable or errors", async () => {
    state.client = null;
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
    expect(await saveLongContextSessionTier(1, "s", "m", 10)).toBeNull();

    state.client = makeClient();
    state.fail = true;
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
    expect(await saveLongContextSessionTier(1, "s", "m", 10)).toBeNull();
  });

  test("replaces a stored tier that is no longer configured", async () => {
    await saveLongContextSessionTier(1, "s", "m", 512000, [512000]);
    expect(await saveLongContextSessionTier(1, "s", "m", 128000, [128000])).toBe(128000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(128000);
  });

  test("renews the TTL on session activity only when rate limiting is off", async () => {
    process.env.SESSION_TTL = "600";
    process.env.ENABLE_RATE_LIMIT = "true";
    await touchLongContextSessionTier(1, "s");
    expect(state.ttls.has("long_context_tier:{1:s}")).toBe(false);

    process.env.ENABLE_RATE_LIMIT = "false";
    await touchLongContextSessionTier(1, "s");
    expect(state.ttls.get("long_context_tier:{1:s}")).toBe(600);

    state.fail = true;
    await expect(touchLongContextSessionTier(1, "s")).resolves.toBeUndefined();
    state.client = null;
    await expect(touchLongContextSessionTier(1, "s")).resolves.toBeUndefined();
  });

  test("snapshots every recorded model tier at admission", async () => {
    await saveLongContextSessionTier(1, "s", "m1", 128000, [128000]);
    await saveLongContextSessionTier(1, "s", "m2", 512000, [512000]);
    state.hashes.get("long_context_tier:{1:s}")?.set("m3", "garbage");
    const snapshot = await snapshotLongContextSessionTiers(1, "s");
    expect([...snapshot.entries()]).toEqual([
      ["m1", [{ threshold: 128000, activatedAt: null }]],
      ["m2", [{ threshold: 512000, activatedAt: null }]],
    ]);
    expect((await snapshotLongContextSessionTiers(1, "missing")).size).toBe(0);
  });

  test("snapshot renews the TTL when rate limiting is off and degrades to empty", async () => {
    process.env.SESSION_TTL = "600";
    process.env.ENABLE_RATE_LIMIT = "0";
    await snapshotLongContextSessionTiers(1, "s");
    expect(state.ttls.get("long_context_tier:{1:s}")).toBe(600);

    state.fail = true;
    expect((await snapshotLongContextSessionTiers(1, "s")).size).toBe(0);
    state.client = null;
    expect((await snapshotLongContextSessionTiers(1, "s")).size).toBe(0);
  });

  test("reads several fields at once and names priority fields", async () => {
    await saveLongContextSessionTier(1, "s", "m", 32000, [32000]);
    await saveLongContextSessionTier(1, "s", "m#priority", 64000, [64000]);
    expect(getLongContextSessionTierField("m", false)).toBe("m");
    expect(getLongContextSessionTierField("m", true)).toBe("m#priority");
    expect(await getLongContextSessionTiers(1, "s", ["m", "m#priority", "x"])).toEqual([
      32000,
      64000,
      null,
    ]);
    expect(await getLongContextSessionTiers(1, "s", [])).toEqual([]);
    state.fail = true;
    expect(await getLongContextSessionTiers(1, "s", ["m"])).toEqual([null]);
    state.client = null;
    expect(await getLongContextSessionTiers(1, "s", ["m"])).toEqual([null]);
  });

  test("termination clears tiers and blocks writes from requests admitted earlier", async () => {
    process.env.SESSION_TTL = "300";
    await saveLongContextSessionTier(1, "s", "m", 128000, [128000], 1000);
    const calls: string[] = [];
    const pipeline = {
      del: (key: string) => {
        calls.push(`del ${key}`);
        state.hashes.delete(key);
      },
      set: (key: string, value: string, mode: "EX", ttl: number) => {
        calls.push(`set ${key} ${mode} ${ttl}`);
        state.strings.set(key, value);
        state.ttls.set(key, ttl);
      },
    };
    appendLongContextSessionTierTermination(pipeline, 1, "s", 5000);
    expect(calls).toEqual([
      "del long_context_tier:{1:s}",
      "set long_context_tier:{1:s}:terminated EX 21600",
    ]);
    expect(getLongContextSessionTierTombstoneKey(1, "s")).toBe(
      "long_context_tier:{1:s}:terminated"
    );
    // 终止前准入的请求：返回计算结果但不写回
    expect(await saveLongContextSessionTier(1, "s", "m", 128000, [128000], 4000)).toBe(128000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
    // 准入时刻未知时同样不写回
    await saveLongContextSessionTier(1, "s", "m", 128000, [128000]);
    expect(await getLongContextSessionTier(1, "s", "m")).toBeNull();
    // 终止后重新准入的请求从零开始，档位 hash 使用会话 TTL；终止标记保留自己的 TTL
    expect(await saveLongContextSessionTier(1, "s", "m", 32000, [32000], 6000)).toBe(32000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(32000);
    expect(state.ttls.get("long_context_tier:{1:s}")).toBe(300);
    expect(state.ttls.get("long_context_tier:{1:s}:terminated")).toBe(21600);
    // 终止前准入的请求既读不到、也不会并入终止后新会话的档位
    expect(await getLongContextSessionTiers(1, "s", ["m"], 4000)).toEqual([null]);
    expect(await getLongContextSessionTiers(1, "s", ["m"], 6000)).toEqual([32000]);
    expect(await saveLongContextSessionTier(1, "s", "m", 1000, [1000, 32000], 4000)).toBe(1000);
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(32000);
  });

  test("activation times keep late settlements from being re-priced retroactively", async () => {
    const valid = [32000, 128000];
    // B completes at t=2000 and crosses 128K first
    expect(await saveLongContextSessionTier(1, "s", "m", 128000, valid, 100, 2000, [128000])).toBe(
      128000
    );
    expect(state.hashes.get("long_context_tier:{1:s}")?.get("m|activated:128000")).toBe("2000");
    expect(getLongContextSessionTierActivationField("m", 128000)).toBe("m|activated:128000");
    // A completed at t=1000 (before B) but settles later: 128K is not yet active for A
    expect(await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 1000 })).toEqual([
      [],
    ]);
    expect(await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 2000 })).toEqual([
      [128000],
    ]);
    // A crossed 32K itself: the save returns 32K, not B's later 128K
    expect(await saveLongContextSessionTier(1, "s", "m", 32000, valid, 100, 1000, [32000])).toBe(
      32000
    );
    // the stored max stays 128K for future requests
    expect(await getLongContextSessionTier(1, "s", "m")).toBe(128000);
    expect((await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 1500 }))[0]).toEqual(
      [32000]
    );
    expect(
      (await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 3000 }))[0].sort()
    ).toEqual([128000, 32000].sort());
    // an earlier crossing moves the activation time back
    await saveLongContextSessionTier(1, "s", "m", 128000, valid, 100, 1500, [128000]);
    expect(state.hashes.get("long_context_tier:{1:s}")?.get("m|activated:128000")).toBe("1500");
    // the snapshot only lists tier fields
    const snapshot = await snapshotLongContextSessionTiers(1, "s");
    expect([...snapshot.keys()]).toEqual(["m"]);
  });

  test("legacy records without an activation time stay active", async () => {
    state.hashes.set("long_context_tier:{1:s}", new Map([["m", "128000"]]));
    expect(await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 1 })).toEqual([
      [128000],
    ]);
    expect(await saveLongContextSessionTier(1, "s", "m", 32000, [32000, 128000], 1, 1)).toBe(
      128000
    );
    expect(await getLongContextSessionTierCandidates(1, "s", [])).toEqual([]);
    state.fail = true;
    expect(await getLongContextSessionTierCandidates(1, "s", ["m"])).toEqual([[]]);
  });

  test("records every crossed threshold and never moves activation on sticky renewals", async () => {
    const valid = [64000, 128000];
    await saveLongContextSessionTier(1, "s", "m", 128000, valid, 100, 2000, [64000, 128000]);
    const hash = state.hashes.get("long_context_tier:{1:s}");
    expect(hash?.get("m|activated:64000")).toBe("2000");
    expect(hash?.get("m|activated:128000")).toBe("2000");
    // a sticky renewal billed earlier (clock skew / late settlement) does not move the activation
    await saveLongContextSessionTier(1, "s", "m", 128000, valid, 100, 1500, []);
    expect(hash?.get("m|activated:128000")).toBe("2000");
    // crossed thresholds outside the valid list are ignored
    await saveLongContextSessionTier(1, "s", "m", 64000, [64000], 100, 1000, [64000, 999]);
    expect(hash?.has("m|activated:999")).toBe(false);
    // removing the 128K tier keeps the 64K activation available
    expect(
      (await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 3000 }))[0].sort()
    ).toEqual([128000, 64000].sort());
    const snapshot = await snapshotLongContextSessionTiers(1, "s");
    expect(snapshot.get("m")).toEqual(
      expect.arrayContaining([
        { threshold: 64000, activatedAt: 1000 },
        { threshold: 128000, activatedAt: 2000 },
      ])
    );
    expect(
      isLongContextSessionTierActive({ threshold: 1, activatedAt: null }, 0) &&
        isLongContextSessionTierActive({ threshold: 1, activatedAt: 5 }, undefined) &&
        !isLongContextSessionTierActive({ threshold: 1, activatedAt: 5 }, 4)
    ).toBe(true);
    expect(await getLongContextSessionTierEntries(1, "s", [])).toEqual([]);
  });

  test("restores known activation times when an expired tier is renewed", async () => {
    await saveLongContextSessionTier(
      1,
      "s",
      "m",
      128000,
      [64000, 128000],
      100,
      5000,
      [],
      [
        [128000, 1000],
        [64000, 900],
        [999, 1],
        [64000, Number.NaN],
      ]
    );
    const hash = state.hashes.get("long_context_tier:{1:s}");
    expect(hash?.get("m")).toBe("128000");
    expect(hash?.get("m|activated:128000")).toBe("1000");
    expect(hash?.get("m|activated:64000")).toBe("900");
    expect(hash?.has("m|activated:999")).toBe(false);
    // a later restore with a newer time keeps the earliest
    await saveLongContextSessionTier(
      1,
      "s",
      "m",
      128000,
      [64000, 128000],
      100,
      6000,
      [],
      [[128000, 3000]]
    );
    expect(hash?.get("m|activated:128000")).toBe("1000");
    // a late settlement that completed before the original activation does not get the tier
    expect((await getLongContextSessionTierCandidates(1, "s", ["m"], { asOfMs: 950 }))[0]).toEqual([
      64000,
    ]);
  });

  test("the admission snapshot ignores a session terminated after admission", async () => {
    process.env.ENABLE_RATE_LIMIT = "0";
    state.hashes.set("long_context_tier:{1:s}", new Map([["m", "200000"]]));
    state.strings.set("long_context_tier:{1:s}:terminated", "1010");
    expect((await snapshotLongContextSessionTiers(1, "s", 1000)).size).toBe(0);
    // no TTL renewal for the post-termination session
    expect(state.ttls.has("long_context_tier:{1:s}")).toBe(false);
    // a request admitted after the termination sees the new session's tiers
    expect((await snapshotLongContextSessionTiers(1, "s", 1020)).get("m")).toEqual([
      { threshold: 200000, activatedAt: null },
    ]);
    state.fail = true;
    expect((await snapshotLongContextSessionTiers(1, "s", 1020)).size).toBe(0);
  });
});
