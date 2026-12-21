import { beforeEach, describe, expect, it, vi } from "vitest";

// A user's providerGroup is the admin grant; a non-admin key may only name granted groups
// (or `*`, which routing intersects with the grant). Translations resolve to the raw key.

const getSessionMock = vi.fn();
vi.mock("@/lib/auth", () => ({
  getSession: getSessionMock,
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => key),
}));

const createKeyMock = vi.fn(async (_data: Record<string, unknown>) => ({ id: 1 }));
vi.mock("@/repository/key", () => ({
  countActiveKeysByUser: vi.fn(async () => 0),
  createKey: createKeyMock,
  findActiveKeyByUserIdAndName: vi.fn(async () => null),
  findKeyById: vi.fn(),
  findKeyList: vi.fn(async () => []),
  findKeysWithStatistics: vi.fn(async () => []),
  resetKeyCostResetAt: vi.fn(),
  updateKey: vi.fn(async () => ({})),
}));

const findUserByIdMock = vi.fn();
vi.mock("@/repository/user", () => ({
  findUserById: findUserByIdMock,
}));

vi.mock("@/lib/audit/emit", () => ({
  emitActionAudit: vi.fn(),
}));

function grantedUser(providerGroup: string) {
  return {
    id: 7,
    name: "vendor-user",
    role: "user" as const,
    providerGroup,
    limit5hUsd: null,
    dailyQuota: null,
    limitWeeklyUsd: null,
    limitMonthlyUsd: null,
    limitTotalUsd: null,
    limitConcurrentSessions: null,
  };
}

async function addSelfKey(providerGroup: string) {
  const { addKey } = await import("@/actions/keys");
  return addKey({ userId: 7, name: "work", providerGroup });
}

describe("addKey provider group grant (non-admin)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockResolvedValue({ user: { id: 7, role: "user" } });
    findUserByIdMock.mockResolvedValue(grantedUser("vendorA,vendorB"));
  });

  it("accepts a subset of the granted groups", async () => {
    const result = await addSelfKey("vendorB");

    expect(result.ok).toBe(true);
    expect(createKeyMock.mock.calls[0][0]).toMatchObject({ provider_group: "vendorB" });
  });

  it("rejects groups outside the grant", async () => {
    const result = await addSelfKey("vendorB,vendorC");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("NO_GROUP_PERMISSION");
    expect(createKeyMock).not.toHaveBeenCalled();
  });

  it("rejects default when the user is not granted default", async () => {
    const result = await addSelfKey("default");

    expect(result.ok).toBe(false);
    expect(createKeyMock).not.toHaveBeenCalled();
  });

  it("accepts default when the user is granted default, without needing a default key", async () => {
    findUserByIdMock.mockResolvedValue(grantedUser("default,vendorA"));

    const result = await addSelfKey("default");

    expect(result.ok).toBe(true);
  });

  it("accepts * (follow the whole grant)", async () => {
    const result = await addSelfKey("*");

    expect(result.ok).toBe(true);
    expect(createKeyMock.mock.calls[0][0]).toMatchObject({ provider_group: "*" });
  });

  it("does not restrict admins (routing still intersects with the grant)", async () => {
    getSessionMock.mockResolvedValue({ user: { id: 1, role: "admin" } });

    const result = await addSelfKey("vendorC");

    expect(result.ok).toBe(true);
  });
});
