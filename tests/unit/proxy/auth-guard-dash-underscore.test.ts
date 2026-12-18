/**
 * `-` and `_` are equivalent in client API keys. The auth guard must:
 *  - look the key up in its canonical form (`_` -> `-`)
 *  - not treat `sk_x` and `sk-x` sent through two headers as conflicting keys
 *  - record the stored key (not the client's spelling) on the auth state, since
 *    message_request.key / usage_ledger.key are joined against keys.key
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveApiKeyAuthOutcome = vi.hoisted(() => vi.fn());
const policyCheck = vi.hoisted(() => vi.fn());
const policyRecordSuccess = vi.hoisted(() => vi.fn());
const policyRecordFailure = vi.hoisted(() => vi.fn());

vi.mock("@/repository/key", () => ({
  resolveApiKeyAuthOutcome,
}));

vi.mock("@/repository/user", () => ({
  markUserExpired: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/security/login-abuse-policy", () => ({
  LoginAbusePolicy: class {
    check = policyCheck;
    recordSuccess = policyRecordSuccess;
    recordFailure = policyRecordFailure;
  },
}));

vi.mock("next-intl/server", () => ({
  getLocale: vi.fn().mockResolvedValue("en"),
}));

const STORED = "sk-0123456789abcdef";

function makeSession(headers: Record<string, string>, url = "http://localhost/v1/messages") {
  return {
    headers: new Headers({ "x-real-ip": "203.0.113.30", ...headers }),
    requestUrl: new URL(url),
    clientIp: null as string | null,
    authState: null as null | { success: boolean; apiKey: string | null },
    setAuthState(state: { success: boolean; apiKey: string | null }) {
      this.authState = state;
    },
  };
}

function okOutcome() {
  return {
    ok: true,
    user: { id: 7, name: "u", isEnabled: true, expiresAt: null },
    key: { id: 9, name: "k", key: STORED },
  };
}

describe("ProxyAuthenticator - and _ equivalence", () => {
  beforeEach(() => {
    vi.resetModules();
    resolveApiKeyAuthOutcome.mockReset().mockResolvedValue(okOutcome());
    policyCheck.mockReset().mockReturnValue({ allowed: true });
    policyRecordSuccess.mockReset();
    policyRecordFailure.mockReset();
  });

  it.each([
    ["authorization", "Bearer sk_0123456789abcdef"],
    ["x-api-key", "sk_0123456789abcdef"],
    ["x-goog-api-key", "sk_0123456789abcdef"],
  ])("looks up %s with _ in canonical form", async (header, value) => {
    const { ProxyAuthenticator } = await import("@/app/v1/_lib/proxy/auth-guard");
    const session = makeSession({ [header]: value });

    const response = await ProxyAuthenticator.ensure(session as never);

    expect(response).toBeNull();
    expect(resolveApiKeyAuthOutcome).toHaveBeenCalledWith(STORED);
    expect(session.authState?.apiKey).toBe(STORED);
    expect(policyCheck).toHaveBeenCalledWith("203.0.113.30", STORED);
    expect(policyRecordSuccess).toHaveBeenCalledWith("203.0.113.30", STORED);
  });

  it("canonicalizes the ?key= query parameter", async () => {
    const { ProxyAuthenticator } = await import("@/app/v1/_lib/proxy/auth-guard");
    const session = makeSession({}, "http://localhost/v1beta/models?key=sk_0123456789abcdef");

    expect(await ProxyAuthenticator.ensure(session as never)).toBeNull();
    expect(resolveApiKeyAuthOutcome).toHaveBeenCalledWith(STORED);
  });

  it("does not treat sk_x and sk-x in two headers as conflicting", async () => {
    const { ProxyAuthenticator } = await import("@/app/v1/_lib/proxy/auth-guard");
    const session = makeSession({
      authorization: "Bearer sk_0123456789abcdef",
      "x-api-key": STORED,
    });

    expect(await ProxyAuthenticator.ensure(session as never)).toBeNull();
    expect(resolveApiKeyAuthOutcome).toHaveBeenCalledTimes(1);
  });

  it("still rejects keys that differ in more than - and _", async () => {
    const { ProxyAuthenticator } = await import("@/app/v1/_lib/proxy/auth-guard");
    const session = makeSession({
      authorization: "Bearer sk_0123456789abcdef",
      "x-api-key": "sk-0123456789abcdee",
    });

    const response = await ProxyAuthenticator.ensure(session as never);

    expect(response?.status).toBe(401);
    expect(resolveApiKeyAuthOutcome).not.toHaveBeenCalled();
    expect(policyRecordFailure).toHaveBeenCalled();
  });

  it("records the stored key from the lookup, not the client's spelling", async () => {
    resolveApiKeyAuthOutcome.mockResolvedValue({
      ...okOutcome(),
      key: { id: 9, name: "k", key: "sk-stored-row" },
    });
    const { ProxyAuthenticator } = await import("@/app/v1/_lib/proxy/auth-guard");
    const session = makeSession({ "x-api-key": "sk_stored_row" });

    expect(await ProxyAuthenticator.ensure(session as never)).toBeNull();
    expect(session.authState?.success).toBe(true);
    expect(session.authState?.apiKey).toBe("sk-stored-row");
  });
});
