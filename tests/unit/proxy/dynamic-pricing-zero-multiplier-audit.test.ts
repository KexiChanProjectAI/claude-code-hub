import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPriceData } from "@/types/model-price";
import type { SystemSettings } from "@/types/system-config";

const asyncTasks: Promise<void>[] = [];
const cloudSyncRequests: Array<{ reason: string }> = [];

const { requestCloudPriceTableSyncMock } = vi.hoisted(() => {
  const requestCloudPriceTableSyncMock = vi.fn((payload: { reason: string }) => {
    cloudSyncRequests.push(payload);
  });
  return { requestCloudPriceTableSyncMock };
});

vi.mock("@/lib/price-sync/cloud-price-updater", () => ({
  requestCloudPriceTableSync: requestCloudPriceTableSyncMock,
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  },
}));

vi.mock("@/repository/model-price", () => ({
  findLatestPriceByModel: vi.fn(),
}));

// Billing reads prices through the process cache; route it straight to the repository mock so
// every test observes its own lookups.
vi.mock("@/lib/cache/model-price-cache", async () => {
  const repository = await import("@/repository/model-price");
  return {
    findLatestPriceByModelCached: (modelName: string) =>
      repository.findLatestPriceByModel(modelName),
  };
});

vi.mock("@/repository/system-config", () => ({
  getSystemSettings: vi.fn(),
}));

vi.mock("@/lib/redis/long-context-session-tier", () => ({
  getLongContextSessionTierEntries: vi.fn(async (_k: unknown, _s: unknown, fields: string[]) =>
    fields.map(() => [])
  ),
  getLongContextSessionTierField: (model: string, priority: boolean) =>
    priority ? `${model}#priority` : model,
  isLongContextSessionTierActive: () => true,
  saveLongContextSessionTier: vi.fn(async () => null),
  snapshotLongContextSessionTiers: vi.fn(async () => new Map()),
}));

vi.mock("@/repository/message", () => ({
  updateMessageRequestCost: vi.fn(),
  updateMessageRequestCostWithBreakdown: vi.fn(),
  updateMessageRequestWinnerCost: vi.fn(),
  updateMessageRequestDetails: vi.fn(),
  updateMessageRequestDetailsDurably: vi.fn(),
  updateMessageRequestDuration: vi.fn(),
}));

vi.mock("@/lib/session-manager", () => ({
  SessionManager: {
    updateSessionUsage: vi.fn(async () => {}),
    storeSessionResponse: vi.fn(async () => {}),
    storeSessionResponseBodySet: vi.fn(async () => {}),
    extractCodexPromptCacheKey: vi.fn(),
    updateSessionWithCodexCacheKey: vi.fn(async () => {}),
  },
}));

vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: {
    trackCost: vi.fn(),
    trackUserDailyCost: vi.fn(),
  },
}));

vi.mock("@/lib/proxy-status-tracker", () => ({
  ProxyStatusTracker: {
    getInstance: () => ({
      endRequest: vi.fn(),
    }),
  },
}));

import { finalizeRequestStats } from "@/app/v1/_lib/proxy/response-handler";
import { ProxySession } from "@/app/v1/_lib/proxy/session";
import { RateLimitService } from "@/lib/rate-limit";
import {
  updateMessageRequestCost,
  updateMessageRequestCostWithBreakdown,
} from "@/repository/message";
import { findLatestPriceByModel } from "@/repository/model-price";
import { getSystemSettings } from "@/repository/system-config";

function makeSystemSettings(
  billingModelSource: SystemSettings["billingModelSource"]
): SystemSettings {
  const now = new Date();
  return {
    id: 1,
    siteTitle: "test",
    allowGlobalUsageView: false,
    currencyDisplay: "USD",
    billingModelSource,
    codexPriorityBillingSource: "requested",
    timezone: null,
    enableAutoCleanup: false,
    cleanupRetentionDays: 30,
    cleanupSchedule: "0 2 * * *",
    cleanupBatchSize: 10000,
    enableClientVersionCheck: false,
    verboseProviderError: false,
    enableHttp2: false,
    enableHighConcurrencyMode: false,
    interceptAnthropicWarmupRequests: false,
    enableThinkingSignatureRectifier: true,
    enableThinkingBudgetRectifier: true,
    enableBillingHeaderRectifier: true,
    enableResponseInputRectifier: true,
    enableCodexSessionIdCompletion: true,
    enableClaudeMetadataUserIdInjection: true,
    enableResponseFixer: true,
    responseFixerConfig: {
      fixTruncatedJson: true,
      fixSseFormat: true,
      fixEncoding: true,
      maxJsonDepth: 200,
      maxFixSize: 1024 * 1024,
    },
    quotaDbRefreshIntervalSeconds: 10,
    quotaLeasePercent5h: 0.05,
    quotaLeasePercentDaily: 0.05,
    quotaLeasePercentWeekly: 0.05,
    quotaLeasePercentMonthly: 0.05,
    quotaLeaseCapUsd: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createSession({
  originalModel,
  redirectedModel,
}: {
  originalModel: string;
  redirectedModel: string;
}): ProxySession {
  const session = new (
    ProxySession as unknown as {
      new (init: {
        startTime: number;
        method: string;
        requestUrl: URL;
        headers: Headers;
        headerLog: string;
        request: { message: Record<string, unknown>; log: string; model: string | null };
        userAgent: string | null;
        context: unknown;
        clientAbortSignal: AbortSignal | null;
      }): ProxySession;
    }
  )({
    startTime: Date.now(),
    method: "POST",
    requestUrl: new URL("http://localhost/v1/messages"),
    headers: new Headers(),
    headerLog: "",
    request: { message: {}, log: "(test)", model: redirectedModel },
    userAgent: null,
    context: {},
    clientAbortSignal: null,
  });

  session.setOriginalModel(originalModel);
  session.setSessionId("sess-test");

  const provider = {
    id: 99,
    name: "test-provider",
    providerType: "claude",
    costMultiplier: 0,
    streamingIdleTimeoutMs: 0,
  } as any;

  const user = {
    id: 123,
    name: "test-user",
    dailyResetTime: "00:00",
    dailyResetMode: "fixed",
  } as any;

  const key = {
    id: 456,
    name: "test-key",
    dailyResetTime: "00:00",
    dailyResetMode: "fixed",
  } as any;

  session.setProvider(provider);
  session.setAuthState({
    user,
    key,
    apiKey: "sk-test",
    success: true,
  });
  session.setMessageContext({
    id: 2000,
    createdAt: new Date(),
    user,
    key,
    apiKey: "sk-test",
  });

  return session;
}

describe("zero provider multiplier still records matched dynamic pricing rules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("records the time window but does not write a cost", async () => {
    vi.mocked(getSystemSettings).mockResolvedValue(makeSystemSettings("redirected"));
    const priceData: ModelPriceData = {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      time_based_pricing: [{ timezone: "UTC", start: "00:00", end: "00:00", multiplier: 0.5 }],
    };
    vi.mocked(findLatestPriceByModel).mockResolvedValue({
      id: 1,
      modelName: "m2",
      priceData,
      source: "manual",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const session = createSession({ originalModel: "m1", redirectedModel: "m2" });
    const responseText = JSON.stringify({
      type: "message",
      usage: { input_tokens: 1000, output_tokens: 100 },
    });
    await finalizeRequestStats(session, responseText, 200, 5);

    expect(updateMessageRequestCost).not.toHaveBeenCalled();
    expect(updateMessageRequestCostWithBreakdown).not.toHaveBeenCalled();
    expect(RateLimitService.trackCost).not.toHaveBeenCalled();
    expect(
      (session.getSpecialSettings() ?? []).some((setting) => setting.type === "time_based_pricing")
    ).toBe(true);
  });

  it("does not record rules when the price itself is missing", async () => {
    vi.mocked(getSystemSettings).mockResolvedValue(makeSystemSettings("redirected"));
    vi.mocked(findLatestPriceByModel).mockResolvedValue({
      id: 1,
      modelName: "m2",
      priceData: {
        mode: "chat",
        output_cost_per_token: 0.000004,
        time_based_pricing: [{ timezone: "UTC", start: "00:00", end: "00:00", multiplier: 0.5 }],
      },
      source: "manual",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const session = createSession({ originalModel: "m1", redirectedModel: "m2" });
    await finalizeRequestStats(
      session,
      JSON.stringify({ type: "message", usage: { input_tokens: 1000, output_tokens: 0 } }),
      200,
      5
    );
    expect(
      (session.getSpecialSettings() ?? []).some((setting) => setting.type === "time_based_pricing")
    ).toBe(false);
  });
});
