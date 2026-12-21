import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Provider } from "@/types/provider";

const circuitBreakerMocks = vi.hoisted(() => ({
  isCircuitOpen: vi.fn(async () => false),
  getCircuitState: vi.fn(() => "closed"),
}));

vi.mock("@/lib/circuit-breaker", () => circuitBreakerMocks);

// One provider group per vendor: the admin grants the user vendors, a key narrows them, and
// the proxy may only route to providers inside both.
describe("ProxyProviderResolver.pickRandomProvider - user grant x key group scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function vendor(id: number, groupTag: string | null): Provider {
    return {
      id,
      name: `vendor-${id}`,
      isEnabled: true,
      providerType: "claude",
      groupTag,
      weight: 1,
      priority: 0,
      costMultiplier: 1,
      allowedModels: null,
    } as unknown as Provider;
  }

  function session(providers: Provider[], userGroup: string | null, keyGroup: string | null) {
    return {
      originalFormat: "claude",
      authState: {
        user: { id: 1, providerGroup: userGroup },
        key: { id: 1, providerGroup: keyGroup },
        apiKey: "sk-test",
        success: true,
      },
      getProvidersSnapshot: async () => providers,
      getOriginalModel: () => "claude-sonnet",
      getCurrentModel: () => "claude-sonnet",
      clientRequestsContext1m: () => false,
    } as any;
  }

  async function resolver() {
    const { ProxyProviderResolver } = await import("@/app/v1/_lib/proxy/provider-selector");
    vi.spyOn(ProxyProviderResolver as any, "filterByLimits").mockImplementation(
      async (...args: unknown[]) => args[0] as Provider[]
    );
    vi.spyOn(ProxyProviderResolver as any, "selectOptimal").mockImplementation(
      (...args: unknown[]) => (args[0] as Provider[])[0] ?? null
    );
    return ProxyProviderResolver as any;
  }

  const providers = [vendor(1, "vendorA"), vendor(2, "vendorB"), vendor(3, "vendorC")];

  test("routes only to providers in both the user grant and the key groups", async () => {
    const r = await resolver();
    const { provider, context } = await r.pickRandomProvider(
      session(providers, "vendorA,vendorB", "vendorB,vendorC"),
      []
    );

    expect(provider?.id).toBe(2);
    expect(context.totalProviders).toBe(1);
    expect(context.groupFilterApplied).toBe(true);
    expect(context.userGroup).toBe("user=vendorA,vendorB;key=vendorB,vendorC");
  });

  test("a key group outside the user grant reaches nothing (fail closed)", async () => {
    const r = await resolver();
    const { provider, context } = await r.pickRandomProvider(
      session(providers, "vendorA", "vendorC"),
      []
    );

    expect(provider).toBeNull();
    expect(context.afterGroupFilter).toBe(0);
  });

  test("a * key follows the whole user grant", async () => {
    const r = await resolver();
    const { context } = await r.pickRandomProvider(session(providers, "vendorA,vendorC", "*"), []);

    expect(context.totalProviders).toBe(2);
  });

  test("an untagged provider needs default on both sides", async () => {
    const r = await resolver();
    const untagged = [vendor(9, null)];

    const denied = await r.pickRandomProvider(session(untagged, "vendorA", "default"), []);
    expect(denied.provider).toBeNull();

    const allowed = await r.pickRandomProvider(session(untagged, "default", "default"), []);
    expect(allowed.provider?.id).toBe(9);
  });

  test("a * key takes group priority overrides from the user grant", async () => {
    const r = await resolver();
    const p = { ...vendor(1, "vendorA"), priority: 5, groupPriorities: { vendorA: 1 } } as Provider;

    expect(r.resolveEffectivePriorityForSession(p, session([p], "vendorA", "*"))).toBe(1);
    expect(r.resolveEffectivePriorityForSession(p, session([p], "vendorA", "vendorB"))).toBe(5);
  });
});
