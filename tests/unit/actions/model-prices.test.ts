import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPrice, ModelPriceData } from "@/types/model-price";

// Mock dependencies
const getSessionMock = vi.fn();
const revalidatePathMock = vi.fn();

// Repository mocks
const findLatestPriceByModelMock = vi.fn();
const findLatestPriceByModelAndSourceMock = vi.fn();
const findAllLatestPricesMock = vi.fn();
const createModelPriceMock = vi.fn();
const upsertModelPriceMock = vi.fn();
const deleteModelPriceByNameMock = vi.fn();
const findAllManualPricesMock = vi.fn();

// Price sync mock
const loadConvertedCloudPriceTableMock = vi.fn();
const applyConvertedCloudPriceTableMock = vi.fn();

vi.mock("@/lib/auth", () => ({
  getSession: () => getSessionMock(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: () => revalidatePathMock(),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/repository/model-price", () => ({
  findLatestPriceByModel: () => findLatestPriceByModelMock(),
  findLatestPriceByModelAndSource: (...args: unknown[]) =>
    findLatestPriceByModelAndSourceMock(...args),
  createModelPrice: (...args: unknown[]) => createModelPriceMock(...args),
  upsertModelPrice: (...args: unknown[]) => upsertModelPriceMock(...args),
  deleteModelPriceByName: (...args: unknown[]) => deleteModelPriceByNameMock(...args),
  findAllManualPrices: () => findAllManualPricesMock(),
  findAllLatestPrices: () => findAllLatestPricesMock(),
  findAllLatestPricesPaginated: vi.fn(async () => ({
    data: [],
    total: 0,
    page: 1,
    pageSize: 50,
    totalPages: 0,
  })),
  hasAnyPriceRecords: vi.fn(async () => false),
}));

vi.mock("@/lib/price-sync/cloud-price-updater", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/price-sync/cloud-price-updater")>();
  return {
    ...actual,
    loadConvertedCloudPriceTable: (...args: unknown[]) => loadConvertedCloudPriceTableMock(...args),
    applyConvertedCloudPriceTable: (...args: unknown[]) =>
      applyConvertedCloudPriceTableMock(...args),
  };
});

/** 构造 loadConvertedCloudPriceTable 的成功返回 */
function makeConvertedTable(models: Record<string, unknown>) {
  return {
    ok: true,
    data: {
      models,
      vendors: [],
      providers: {},
      version: "test-version",
      currency: "USD",
      refreshedAt: "2026-07-01T00:00:00.000Z",
    },
  };
}

// Helper to create mock ModelPrice
function makeMockPrice(
  modelName: string,
  priceData: Partial<ModelPriceData>,
  source: "cloud" | "litellm" | "manual" = "manual"
): ModelPrice {
  const now = new Date();
  return {
    id: Math.floor(Math.random() * 1000),
    modelName,
    priceData: {
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000002,
      ...priceData,
    },
    source,
    createdAt: now,
    updatedAt: now,
  };
}

describe("Model Price Actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: admin session
    getSessionMock.mockResolvedValue({ user: { id: 1, role: "admin" } });
    findAllLatestPricesMock.mockResolvedValue([]);
  });

  describe("getAvailableModelCatalog", () => {
    it("returns chat models only by default", async () => {
      findAllLatestPricesMock.mockResolvedValue([
        makeMockPrice("gpt-4.1", { mode: "chat" }),
        makeMockPrice("gpt-image-2", { mode: "image_generation" }),
      ]);

      const { getAvailableModelCatalog } = await import("@/actions/model-prices");
      const result = await getAvailableModelCatalog();

      expect(result.map((item) => item.modelName)).toEqual(["gpt-4.1"]);
    });

    it("returns all model types when scope is all", async () => {
      findAllLatestPricesMock.mockResolvedValue([
        makeMockPrice("gpt-image-2", { mode: "image_generation" }),
        makeMockPrice("gpt-4.1", { mode: "chat" }),
      ]);

      const { getAvailableModelCatalog } = await import("@/actions/model-prices");
      const result = await getAvailableModelCatalog({ scope: "all" });

      expect(result.map((item) => item.modelName)).toEqual(
        expect.arrayContaining(["gpt-image-2", "gpt-4.1"])
      );
    });
  });

  describe("getAvailableModelsByProviderType", () => {
    it("keeps using the chat-only catalog", async () => {
      findAllLatestPricesMock.mockResolvedValue([
        makeMockPrice("gpt-4.1", { mode: "chat" }),
        makeMockPrice("gpt-image-2", { mode: "image_generation" }),
      ]);

      const { getAvailableModelsByProviderType } = await import("@/actions/model-prices");
      const result = await getAvailableModelsByProviderType();

      expect(result).toEqual(["gpt-4.1"]);
    });
  });

  describe("upsertSingleModelPrice", () => {
    it("should create a new model price for admin", async () => {
      const mockResult = makeMockPrice("gpt-5.5", {
        mode: "chat",
        input_cost_per_token: 0.000015,
        output_cost_per_token: 0.00006,
      });
      upsertModelPriceMock.mockResolvedValue(mockResult);

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "gpt-5.5",
        mode: "chat",
        litellmProvider: "openai",
        inputCostPerToken: 0.000015,
        outputCostPerToken: 0.00006,
      });

      expect(result.ok).toBe(true);
      expect(result.data?.modelName).toBe("gpt-5.5");
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "gpt-5.5",
        expect.objectContaining({
          mode: "chat",
          litellm_provider: "openai",
          input_cost_per_token: 0.000015,
          output_cost_per_token: 0.00006,
        })
      );
    });

    it("should accept valid tier and time-window fields from extra JSON", async () => {
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("deepseek-chat", { mode: "chat" }));

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const tiers = [{ threshold_tokens: 128000, input_multiplier: 2 }];
      const windows = [
        { timezone: "Asia/Shanghai", start: "00:30", end: "08:30", multiplier: 0.5 },
      ];
      const result = await upsertSingleModelPrice({
        modelName: "deepseek-chat",
        mode: "chat",
        inputCostPerToken: 0.00000027,
        extraFieldsJson: JSON.stringify({
          long_context_pricing_tiers: tiers,
          time_based_pricing: windows,
        }),
      });

      expect(result.ok).toBe(true);
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "deepseek-chat",
        expect.objectContaining({ long_context_pricing_tiers: tiers, time_based_pricing: windows })
      );
    });

    it("should reject invalid time-window fields", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "deepseek-chat",
        mode: "chat",
        extraFieldsJson: JSON.stringify({
          time_based_pricing: [{ start: "25:00", end: "08:30", multiplier: 0.5 }],
        }),
      });

      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("INVALID_DYNAMIC_PRICING");
      expect(result.errorParams).toEqual({
        location: "time_based_pricing[0].start",
        field: "time_based_pricing",
        index: 0,
        reason: "start",
      });
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should validate dynamic pricing before numeric coercion of extra fields", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");

      // 负数倍率不应被通用清理抛成 JSON 解析错误，而是返回动态定价错误码
      const negative = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        extraFieldsJson: JSON.stringify({
          time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: -1 }],
        }),
      });
      expect(negative.errorCode).toBe("INVALID_DYNAMIC_PRICING");
      expect(negative.errorParams).toMatchObject({ reason: "multiplier" });

      // 字符串倍率不做数值转换，校验直接拒绝
      const stringy = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          long_context_pricing_tiers: [{ threshold_tokens: 1000, input_cost_per_token: "0.5" }],
        }),
      });
      expect(stringy.errorParams).toMatchObject({
        location: "long_context_pricing_tiers[0].input_cost_per_token",
      });
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should validate tiers against the assembled price data", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");

      const noBase = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        extraFieldsJson: JSON.stringify({
          long_context_pricing_tiers: [{ threshold_tokens: 32000, input_multiplier: 2 }],
        }),
      });
      expect(noBase.errorParams).toMatchObject({ reason: "unresolvable" });

      const duplicate = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          long_context_pricing: { threshold_tokens: 128000, input_multiplier: 2 },
          long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 3 }],
        }),
      });
      expect(duplicate.errorParams).toMatchObject({
        location: "long_context_pricing_tiers[0].duplicate_threshold",
      });

      const legacy = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          long_context_pricing: { threshold_tokens: -5, input_multiplier: 2 },
        }),
      });
      expect(legacy.errorParams).toMatchObject({
        location: "long_context_pricing[0].threshold_tokens",
      });
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should reject provider-scoped dynamic pricing without a generic sanitization error", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");

      const stringy = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          pricing: {
            "google-vertex": {
              input_cost_per_token: 0.000001,
              time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: "0.5" }],
            },
          },
        }),
      });
      expect(stringy.ok).toBe(false);
      expect(stringy.errorCode).toBe("INVALID_DYNAMIC_PRICING");
      // 手动价格不应用 provider 节点，节点内的动态规则整体拒绝
      expect(stringy.errorParams).toEqual({
        location: "pricing.google-vertex.time_based_pricing[0].provider_scope_unsupported",
        field: "pricing.google-vertex.time_based_pricing",
        index: 0,
        reason: "provider_scope_unsupported",
      });

      // 负数阶梯价不会被通用清理抛成 JSON 解析错误，而是同样返回动态定价错误码
      const negative = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          pricing: {
            "google-vertex": {
              input_cost_per_token: 0.000001,
              long_context_pricing_tiers: [{ threshold_tokens: 1000, input_cost_per_token: -1 }],
            },
          },
        }),
      });
      expect(negative.errorCode).toBe("INVALID_DYNAMIC_PRICING");
      expect(negative.errorParams).toMatchObject({
        field: "pricing.google-vertex.long_context_pricing_tiers",
        reason: "provider_scope_unsupported",
      });
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should reject even a valid provider-scoped window", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          pricing: {
            "google-vertex": {
              input_cost_per_token: 0.000002,
              time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
            },
          },
        }),
      });
      expect(result.ok).toBe(false);
      expect(result.errorParams).toMatchObject({
        field: "pricing.google-vertex.time_based_pricing",
        reason: "provider_scope_unsupported",
      });
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should still coerce provider-node base prices", async () => {
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("m", { mode: "chat" }));
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          pricing: { "google-vertex": { input_cost_per_token: "0.000002" } },
        }),
      });
      expect(result.ok).toBe(true);
      const saved = upsertModelPriceMock.mock.calls[0][1] as {
        pricing: Record<string, Record<string, unknown>>;
      };
      expect(saved.pricing["google-vertex"].input_cost_per_token).toBe(0.000002);
    });

    it("should reject a negative ordinary price in extra JSON", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({ input_cost_per_token_above_200k_tokens: -0.000001 }),
      });
      expect(result.ok).toBe(false);
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should save a prefilled CPT-converted record and drop the CPT marker", async () => {
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("gpt-x", { mode: "chat" }));
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "gpt-x",
        mode: "chat",
        inputCostPerToken: 0.000002,
        extraFieldsJson: JSON.stringify({
          price_table_format: "cpt-v1",
          vendor: "openai",
          slug: "openai/gpt-x",
          official_pricing_provider: "openai",
          providers: ["openai"],
          pricing: { openai: { input_cost_per_token: 0.000002, official: true } },
        }),
      });
      expect(result.ok).toBe(true);
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved).not.toHaveProperty("price_table_format");
      expect(saved.vendor).toBe("openai");
    });

    it("should treat null prices in extra JSON as unconfigured, like the bulk import", async () => {
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("m", { mode: "chat" }));
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        inputCostPerToken: 0.000001,
        extraFieldsJson: JSON.stringify({
          input_cost_per_token_above_200k_tokens: null,
          pricing: { openai: { output_cost_per_token: null, input_cost_per_token: 0.000001 } },
        }),
      });
      expect(result.ok).toBe(true);
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved).not.toHaveProperty("input_cost_per_token_above_200k_tokens");
      expect(saved.pricing).toEqual({ openai: { input_cost_per_token: 0.000001 } });
    });

    it("should keep base-field coercion for non-dynamic extra fields", async () => {
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("m", { mode: "chat" }));
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "m",
        mode: "chat",
        extraFieldsJson: JSON.stringify({ input_cost_per_token_above_200k_tokens: "0.000002" }),
      });
      expect(result.ok).toBe(true);
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "m",
        expect.objectContaining({ input_cost_per_token_above_200k_tokens: 0.000002 })
      );
    });

    it("should reject a non-array tier field", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "x",
        mode: "chat",
        extraFieldsJson: JSON.stringify({ long_context_pricing_tiers: { threshold_tokens: 1 } }),
      });

      expect(result.ok).toBe(false);
      expect(result.errorParams).toEqual({
        location: "long_context_pricing_tiers",
        field: "long_context_pricing_tiers",
      });
    });

    it("should reject empty model name", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "  ",
        mode: "chat",
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain("模型名称");
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should reject non-admin users", async () => {
      getSessionMock.mockResolvedValue({ user: { id: 2, role: "user" } });

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "test-model",
        mode: "chat",
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain("无权限");
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should handle image generation mode", async () => {
      const mockResult = makeMockPrice("dall-e-3", {
        mode: "image_generation",
        output_cost_per_image: 0.04,
      });
      upsertModelPriceMock.mockResolvedValue(mockResult);

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "dall-e-3",
        mode: "image_generation",
        litellmProvider: "openai",
        outputCostPerImage: 0.04,
      });

      expect(result.ok).toBe(true);
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "dall-e-3",
        expect.objectContaining({
          mode: "image_generation",
          output_cost_per_image: 0.04,
        })
      );
    });

    it("should merge extra JSON fields into price data", async () => {
      const mockResult = makeMockPrice("omni-model", {
        mode: "chat",
        input_cost_per_second: 0.5,
        file_search_cost_per_1k_calls: 2,
      });
      upsertModelPriceMock.mockResolvedValue(mockResult);

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "omni-model",
        mode: "chat",
        inputCostPerToken: 0.000015,
        extraFieldsJson: JSON.stringify({
          input_cost_per_second: 0.5,
          file_search_cost_per_1k_calls: 2,
        }),
      });

      expect(result.ok).toBe(true);
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "omni-model",
        expect.objectContaining({
          mode: "chat",
          input_cost_per_token: 0.000015,
          input_cost_per_second: 0.5,
          file_search_cost_per_1k_calls: 2,
        })
      );
    });

    it("should reject invalid extra JSON", async () => {
      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "broken-model",
        mode: "chat",
        extraFieldsJson: "{invalid",
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain("JSON");
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should let managed form fields override conflicting extra JSON fields", async () => {
      const mockResult = makeMockPrice("conflict-model", {
        mode: "chat",
        input_cost_per_token: 0.000015,
      });
      upsertModelPriceMock.mockResolvedValue(mockResult);

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "conflict-model",
        mode: "chat",
        inputCostPerToken: 0.000015,
        extraFieldsJson: JSON.stringify({
          mode: "image_generation",
          input_cost_per_token: 999,
          input_cost_per_second: 0.25,
        }),
      });

      expect(result.ok).toBe(true);
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "conflict-model",
        expect.objectContaining({
          mode: "chat",
          input_cost_per_token: 0.000015,
          input_cost_per_second: 0.25,
        })
      );
    });

    it("should handle repository errors gracefully", async () => {
      upsertModelPriceMock.mockRejectedValue(new Error("Database error"));

      const { upsertSingleModelPrice } = await import("@/actions/model-prices");
      const result = await upsertSingleModelPrice({
        modelName: "test-model",
        mode: "chat",
      });

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("deleteSingleModelPrice", () => {
    it("should delete a model price for admin", async () => {
      deleteModelPriceByNameMock.mockResolvedValue(undefined);

      const { deleteSingleModelPrice } = await import("@/actions/model-prices");
      const result = await deleteSingleModelPrice("gpt-5.5");

      expect(result.ok).toBe(true);
      expect(deleteModelPriceByNameMock).toHaveBeenCalledWith("gpt-5.5");
    });

    it("should reject empty model name", async () => {
      const { deleteSingleModelPrice } = await import("@/actions/model-prices");
      const result = await deleteSingleModelPrice("");

      expect(result.ok).toBe(false);
      expect(result.error).toContain("模型名称");
      expect(deleteModelPriceByNameMock).not.toHaveBeenCalled();
    });

    it("should reject non-admin users", async () => {
      getSessionMock.mockResolvedValue({ user: { id: 2, role: "user" } });

      const { deleteSingleModelPrice } = await import("@/actions/model-prices");
      const result = await deleteSingleModelPrice("test-model");

      expect(result.ok).toBe(false);
      expect(result.error).toContain("无权限");
      expect(deleteModelPriceByNameMock).not.toHaveBeenCalled();
    });

    it("should handle repository errors gracefully", async () => {
      deleteModelPriceByNameMock.mockRejectedValue(new Error("Database error"));

      const { deleteSingleModelPrice } = await import("@/actions/model-prices");
      const result = await deleteSingleModelPrice("test-model");

      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("checkLiteLLMSyncConflicts", () => {
    it("should return no conflicts when no manual prices exist", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      loadConvertedCloudPriceTableMock.mockResolvedValue(
        makeConvertedTable({
          "claude-3-opus": { mode: "chat", input_cost_per_token: 0.000015 },
        })
      );

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(true);
      expect(result.data?.hasConflicts).toBe(false);
      expect(result.data?.conflicts).toHaveLength(0);
    });

    it("should detect conflicts when manual prices exist in LiteLLM", async () => {
      const manualPrice = makeMockPrice("claude-3-opus", {
        mode: "chat",
        input_cost_per_token: 0.00001,
        output_cost_per_token: 0.00002,
      });

      findAllManualPricesMock.mockResolvedValue(new Map([["claude-3-opus", manualPrice]]));

      loadConvertedCloudPriceTableMock.mockResolvedValue(
        makeConvertedTable({
          "claude-3-opus": {
            mode: "chat",
            input_cost_per_token: 0.000015,
            output_cost_per_token: 0.00006,
          },
        })
      );

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(true);
      expect(result.data?.hasConflicts).toBe(true);
      expect(result.data?.conflicts).toHaveLength(1);
      expect(result.data?.conflicts[0]?.modelName).toBe("claude-3-opus");
      expect(result.data?.conflicts[0]?.cloudPrice.input_cost_per_token).toBe(0.000015);
    });

    it("should not report conflicts for manual prices not in LiteLLM", async () => {
      const manualPrice = makeMockPrice("custom-model", {
        mode: "chat",
        input_cost_per_token: 0.00001,
      });

      findAllManualPricesMock.mockResolvedValue(new Map([["custom-model", manualPrice]]));

      loadConvertedCloudPriceTableMock.mockResolvedValue(
        makeConvertedTable({
          "claude-3-opus": { mode: "chat", input_cost_per_token: 0.000015 },
        })
      );

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(true);
      expect(result.data?.hasConflicts).toBe(false);
      expect(result.data?.conflicts).toHaveLength(0);
    });

    it("should reject non-admin users", async () => {
      getSessionMock.mockResolvedValue({ user: { id: 2, role: "user" } });

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(false);
      expect(result.error).toContain("无权限");
    });

    it("should handle network errors gracefully", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      loadConvertedCloudPriceTableMock.mockResolvedValue({
        ok: false,
        error: "云端价格表拉取失败：mock",
      });

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(false);
      expect(result.error).toContain("云端");
    });

    it("should handle invalid schema gracefully", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      loadConvertedCloudPriceTableMock.mockResolvedValue({
        ok: false,
        error: "价格表格式无效：schema 不是 cchp.pricing-table/v1（实际为 other/v9）",
      });

      const { checkLiteLLMSyncConflicts } = await import("@/actions/model-prices");
      const result = await checkLiteLLMSyncConflicts();

      expect(result.ok).toBe(false);
      expect(result.error).toContain("schema");
    });
  });

  describe("processPriceTableInternal - source handling", () => {
    it("should skip manual prices during sync by default", async () => {
      const manualPrice = makeMockPrice("custom-model", {
        mode: "chat",
        input_cost_per_token: 0.00001,
      });

      findAllManualPricesMock.mockResolvedValue(new Map([["custom-model", manualPrice]]));
      findAllLatestPricesMock.mockResolvedValue([manualPrice]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "custom-model": {
            mode: "chat",
            input_cost_per_token: 0.000015,
          },
        })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.skippedConflicts).toContain("custom-model");
      expect(result.data?.unchanged).toContain("custom-model");
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });

    it("should overwrite manual prices when specified", async () => {
      const manualPrice = makeMockPrice("custom-model", {
        mode: "chat",
        input_cost_per_token: 0.00001,
      });

      findAllManualPricesMock.mockResolvedValue(new Map([["custom-model", manualPrice]]));
      findAllLatestPricesMock.mockResolvedValue([manualPrice]);
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice(
          "custom-model",
          {
            mode: "chat",
            input_cost_per_token: 0.000015,
          },
          "litellm"
        )
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "custom-model": {
            mode: "chat",
            input_cost_per_token: 0.000015,
          },
        }),
        ["custom-model"] // Overwrite list
      );

      expect(result.ok).toBe(true);
      expect(result.data?.updated).toContain("custom-model");
      // The overwrite is an atomic replace (delete + insert in one transaction).
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "custom-model",
        expect.any(Object),
        "cloud"
      );
    });

    it("should add new models with cloud source", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockResolvedValue(
        makeMockPrice(
          "new-model",
          {
            mode: "chat",
          },
          "litellm"
        )
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "new-model": {
            mode: "chat",
            input_cost_per_token: 0.000001,
          },
        })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.added).toContain("new-model");
      expect(createModelPriceMock).toHaveBeenCalledWith("new-model", expect.any(Object), "cloud");
    });

    it("should skip metadata fields like sample_spec", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          sample_spec: { description: "This is metadata" },
          "real-model": { mode: "chat", input_cost_per_token: 0.000001 },
        })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.total).toBe(1); // Only real-model
      expect(result.data?.failed).not.toContain("sample_spec");
    });

    it("should skip entries without mode field", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "invalid-model": { input_cost_per_token: 0.000001 }, // No mode
          "valid-model": { mode: "chat", input_cost_per_token: 0.000001 },
        })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.failed).toContain("invalid-model");
    });

    it("should ignore dangerous keys when comparing price data", async () => {
      const existing = makeMockPrice(
        "safe-model",
        {
          mode: "chat",
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        "cloud"
      );

      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([existing]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "safe-model": {
            mode: "chat",
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
            constructor: { prototype: { polluted: true } },
          },
        })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.unchanged).toContain("safe-model");
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });

    it("should persist models with the manual source when source='manual' (local upload)", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockResolvedValue(
        makeMockPrice("new-model", { mode: "chat" }, "manual")
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({ "new-model": { mode: "chat", input_cost_per_token: 0.000001 } }),
        undefined,
        "manual"
      );

      expect(result.ok).toBe(true);
      expect(result.data?.added).toContain("new-model");
      expect(createModelPriceMock).toHaveBeenCalledWith("new-model", expect.any(Object), "manual");
    });

    it("should reject uploaded models with invalid dynamic pricing and report the reason", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockResolvedValue(makeMockPrice("ok-model", { mode: "chat" }, "manual"));

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "ok-model": { mode: "chat", input_cost_per_token: 0.000001 },
          "bad-model": {
            mode: "chat",
            input_cost_per_token: 0.000001,
            time_based_pricing: [{ start: "00:00", end: "08:00", timezone: 8, multiplier: 0.5 }],
          },
        }),
        undefined,
        "manual"
      );

      expect(result.ok).toBe(true);
      expect(result.data?.added).toEqual(["ok-model"]);
      expect(result.data?.failed).toEqual(["bad-model"]);
      expect(result.data?.failedReasons).toEqual({
        "bad-model": "INVALID_DYNAMIC_PRICING: time_based_pricing[0].timezone",
      });
      expect(createModelPriceMock).toHaveBeenCalledTimes(1);
    });

    it("should reject non-redundant provider-scoped dynamic pricing and keep the DB record", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([
        makeMockPrice("paid-model", { mode: "chat", input_cost_per_token: 0.000003 }, "manual"),
      ]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          // 节点规则与顶层不同
          "node-only-window": {
            mode: "chat",
            input_cost_per_token: 0.000001,
            pricing: {
              "google-vertex": {
                input_cost_per_token: 0.000001,
                time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
              },
            },
          },
          // 旧版导出：顶层没有可计费价格，价格与阶梯都在节点里
          "paid-model": {
            mode: "chat",
            pricing: {
              openai: {
                input_cost_per_token: 0.000003,
                long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 2 }],
              },
            },
          },
        }),
        undefined,
        "manual"
      );

      expect(result.data?.failed.sort()).toEqual(["node-only-window", "paid-model"]);
      expect(result.data?.failedReasons).toEqual({
        "node-only-window":
          "INVALID_DYNAMIC_PRICING: pricing.google-vertex.time_based_pricing[0].provider_scope_unsupported",
        "paid-model":
          "INVALID_DYNAMIC_PRICING: pricing.openai.long_context_pricing_tiers[0].provider_scope_unsupported",
      });
      expect(createModelPriceMock).not.toHaveBeenCalled();
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
    });

    it("should not trust the CPT marker on a manually uploaded exported record", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          exported: {
            mode: "chat",
            price_table_format: "cpt-v1",
            input_cost_per_token: 0.000001,
            pricing: {
              deepseek: {
                input_cost_per_token: 0.000001,
                // 导出后手工加的节点分时规则，顶层没有
                time_based_pricing: [{ start: "00:30", end: "08:30", multiplier: 0.5 }],
              },
            },
          },
        }),
        undefined,
        "manual"
      );

      expect(result.data?.failed).toEqual(["exported"]);
      expect(result.data?.failedReasons?.exported).toBe(
        "INVALID_DYNAMIC_PRICING: pricing.deepseek.time_based_pricing[0].provider_scope_unsupported"
      );
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });

    it("should trust provider nodes only for records converted in this run, and drop the marker", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          converted: {
            mode: "chat",
            price_table_format: "cpt-v1",
            input_cost_per_token: 0.000001,
            pricing: {
              other: {
                input_cost_per_token: 0.000002,
                long_context_pricing_tiers: [{ threshold_tokens: 64000, input_multiplier: 2 }],
              },
            },
          },
        }),
        undefined,
        "manual",
        { trustCptProviderNodes: true }
      );

      expect(result.data?.failed).toEqual([]);
      const saved = createModelPriceMock.mock.calls[0][1] as ModelPriceData;
      expect(saved.pricing?.other).toEqual({ input_cost_per_token: 0.000002 });
      expect(saved).not.toHaveProperty("price_table_format");
    });

    it("should strip trusted CPT node rules when the top level only has image or search prices", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "image-only": {
            mode: "image_generation",
            price_table_format: "cpt-v1",
            output_cost_per_image: 0.04,
            pricing: {
              other: {
                output_cost_per_image: 0.05,
                long_context_pricing_tiers: [{ threshold_tokens: 64000, input_multiplier: 2 }],
              },
            },
          },
        }),
        undefined,
        "manual",
        { trustCptProviderNodes: true }
      );

      expect(result.data?.failed).toEqual([]);
      expect(result.data?.added).toEqual(["image-only"]);
      const saved = createModelPriceMock.mock.calls[0][1] as ModelPriceData;
      expect(saved.pricing?.other).toEqual({ output_cost_per_image: 0.05 });
    });

    it("should strip provider-scoped dynamic pricing that mirrors the top level", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      const tiers = [{ threshold_tokens: 128000, input_multiplier: 2 }];

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          exported: {
            mode: "chat",
            input_cost_per_token: 0.000001,
            long_context_pricing_tiers: tiers,
            pricing: {
              alibaba: { input_cost_per_token: 0.000001, long_context_pricing_tiers: tiers },
            },
          },
        }),
        undefined,
        "manual"
      );

      expect(result.data?.failed).toEqual([]);
      const saved = createModelPriceMock.mock.calls[0][1] as ModelPriceData;
      expect(saved.long_context_pricing_tiers).toEqual(tiers);
      expect(saved.pricing?.alibaba).toEqual({ input_cost_per_token: 0.000001 });
    });

    it("should reject uploaded models with negative ordinary prices and keep the DB record", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([
        makeMockPrice("neg-model", { mode: "chat", input_cost_per_token: 0.000001 }, "manual"),
      ]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "neg-model": {
            mode: "chat",
            input_cost_per_token: -0.000001,
            output_cost_per_token: 0.000004,
            time_based_pricing: [{ start: "00:00", end: "00:00", multiplier: 0.5 }],
          },
          "str-model": { mode: "chat", output_cost_per_image: "0.04" },
          "null-model": {
            mode: "chat",
            input_cost_per_token: 0.000001,
            input_cost_per_image: null,
          },
        }),
        undefined,
        "manual"
      );

      expect(result.data?.failed.sort()).toEqual(["neg-model", "str-model"]);
      expect(result.data?.failedReasons).toEqual({
        "neg-model": "INVALID_PRICE: input_cost_per_token",
        "str-model": "INVALID_PRICE: output_cost_per_image",
      });
      expect(result.data?.added).toEqual(["null-model"]);
      // null 价格按“未配置”去掉后入库
      const nullSaved = createModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(nullSaved).not.toHaveProperty("input_cost_per_image");
      expect(upsertModelPriceMock).not.toHaveBeenCalled();
      expect(createModelPriceMock).toHaveBeenCalledTimes(1);
    });

    it("should not apply manual dynamic pricing validation to cloud sync", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockResolvedValue(makeMockPrice("cloud-model", { mode: "chat" }));

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({
          "cloud-model": { mode: "chat", time_based_pricing: "not-an-array" },
        })
      );
      expect(result.data?.added).toEqual(["cloud-model"]);
    });

    it("should protect a locally-uploaded (manual) model from later auto-sync overwrite", async () => {
      // Regression: a user-created local model must survive an unattended cloud sync.
      const manualPrice = makeMockPrice("my-custom-model", {
        mode: "chat",
        input_cost_per_token: 0.123,
      });
      findAllManualPricesMock.mockResolvedValue(new Map([["my-custom-model", manualPrice]]));
      findAllLatestPricesMock.mockResolvedValue([manualPrice]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      // Auto-sync writes 'litellm' (default) with a different cloud price and no overwrite list.
      const result = await processPriceTableInternal(
        JSON.stringify({ "my-custom-model": { mode: "chat", input_cost_per_token: 0.999 } })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.skippedConflicts).toContain("my-custom-model");
      expect(createModelPriceMock).not.toHaveBeenCalled();
      expect(deleteModelPriceByNameMock).not.toHaveBeenCalled();
    });

    it("should atomically replace a changed cloud price via upsert (no orphan rows)", async () => {
      const existing = makeMockPrice(
        "cloud-model",
        { mode: "chat", input_cost_per_token: 0.001 },
        "litellm"
      );
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([existing]);
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("cloud-model", { mode: "chat", input_cost_per_token: 0.002 }, "litellm")
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({ "cloud-model": { mode: "chat", input_cost_per_token: 0.002 } })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.updated).toContain("cloud-model");
      // Transactional replace, not a separate delete + insert.
      expect(upsertModelPriceMock).toHaveBeenCalledWith("cloud-model", expect.any(Object), "cloud");
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });

    it("should convert an existing cloud (litellm) model to manual on local upload", async () => {
      const existing = makeMockPrice(
        "shared-model",
        { mode: "chat", input_cost_per_token: 0.001 },
        "litellm"
      );
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([existing]);
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("shared-model", { mode: "chat", input_cost_per_token: 0.001 }, "manual")
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({ "shared-model": { mode: "chat", input_cost_per_token: 0.001 } }),
        undefined,
        "manual"
      );

      expect(result.ok).toBe(true);
      expect(result.data?.updated).toContain("shared-model");
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "shared-model",
        expect.any(Object),
        "manual"
      );
    });

    it("should update an existing manual model on local re-upload (manual source bypasses skip)", async () => {
      // Regression: re-uploading a price file to revise a user's own model must apply,
      // not be silently skipped as a conflict.
      const manualPrice = makeMockPrice("my-model", { mode: "chat", input_cost_per_token: 0.1 });
      findAllManualPricesMock.mockResolvedValue(new Map([["my-model", manualPrice]]));
      findAllLatestPricesMock.mockResolvedValue([manualPrice]);
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("my-model", { mode: "chat", input_cost_per_token: 0.2 }, "manual")
      );

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({ "my-model": { mode: "chat", input_cost_per_token: 0.2 } }),
        undefined,
        "manual"
      );

      expect(result.ok).toBe(true);
      expect(result.data?.updated).toContain("my-model");
      expect(result.data?.skippedConflicts).not.toContain("my-model");
      expect(upsertModelPriceMock).toHaveBeenCalledWith("my-model", expect.any(Object), "manual");
    });

    it("should normalize whitespace in cloud model names before manual protection", async () => {
      const manualPrice = makeMockPrice("claude-3", { mode: "chat", input_cost_per_token: 0.123 });
      findAllManualPricesMock.mockResolvedValue(new Map([["claude-3", manualPrice]]));
      findAllLatestPricesMock.mockResolvedValue([manualPrice]);

      const { processPriceTableInternal } = await import("@/actions/model-prices");
      const result = await processPriceTableInternal(
        JSON.stringify({ "  claude-3  ": { mode: "chat", input_cost_per_token: 0.999 } })
      );

      expect(result.ok).toBe(true);
      expect(result.data?.skippedConflicts).toContain("claude-3");
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });
  });

  describe("uploadPriceTable - local-first", () => {
    it("should store uploaded models with manual source so auto-sync cannot overwrite them", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockResolvedValue(
        makeMockPrice("my-custom-model", { mode: "chat", input_cost_per_token: 0.001 }, "manual")
      );

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(
        JSON.stringify({ "my-custom-model": { mode: "chat", input_cost_per_token: 0.001 } })
      );

      expect(result.ok).toBe(true);
      expect(createModelPriceMock).toHaveBeenCalledWith(
        "my-custom-model",
        expect.any(Object),
        "manual"
      );
    });

    it("should import a CPT v1 table with tiers, stripping dynamic rules from provider nodes", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockImplementation(async (name: string, data: ModelPriceData) =>
        makeMockPrice(name, data, "manual")
      );

      const variant = (provider: string, official: boolean, threshold: number) => ({
        provider,
        official,
        source: "test",
        charges: {
          prompt: { unit: "per_M_tokens", price: "2" },
          completion: { unit: "per_M_tokens", price: "8" },
        },
        tracks: [
          { label: "standard", factor: "1", triggers: [] },
          {
            label: "long",
            factor: "2",
            triggers: [{ kind: "input_tokens_above", threshold }],
          },
        ],
      });
      const model = (name: string, vendor: string, family: string, threshold: number) => ({
        slug: `${vendor}/${name}`,
        model_name: name,
        vendor,
        display_name: name,
        family,
        model_type: "chat",
        endpoints: { inbound: ["openai-chat"], outbound: ["openai-chat"] },
        pricing: [variant(vendor, true, threshold), variant("openrouter", false, threshold)],
      });
      const table = {
        schema: "cchp.pricing-table/v1",
        version: "upload-test",
        currency: "USD",
        refreshed_at: "2026-07-01T00:00:00.000Z",
        providers: {},
        models: [
          model("qwen-long", "alibaba", "qwen", 128000),
          model("gpt-x", "openai", "gpt", 200000),
        ],
      };

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(JSON.stringify(table));

      expect(result.ok).toBe(true);
      expect(result.data?.failed).toEqual([]);
      expect(result.data?.added.sort()).toEqual(["gpt-x", "qwen-long"]);
      for (const [name, data] of createModelPriceMock.mock.calls as Array<
        [string, ModelPriceData, string]
      >) {
        // 顶层保留阶梯价（手动价格在运行时只用顶层）
        expect(data.long_context_pricing_tiers?.length, name).toBe(1);
        for (const node of Object.values(data.pricing ?? {})) {
          expect(node).not.toHaveProperty("long_context_pricing_tiers");
          expect(node).not.toHaveProperty("long_context_pricing");
          expect(node).not.toHaveProperty("time_based_pricing");
          expect(node.input_cost_per_token).toBeCloseTo(0.000002, 12);
        }
      }
    });

    it("should report CPT models that failed conversion as failed, not as success", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockImplementation(async (name: string, data: ModelPriceData) =>
        makeMockPrice(name, data, "manual")
      );
      const variant = {
        provider: "alibaba",
        official: true,
        source: "test",
        charges: { prompt: { unit: "per_M_tokens", price: "2" } },
      };
      const table = {
        schema: "cchp.pricing-table/v1",
        version: "upload-partial",
        currency: "USD",
        refreshed_at: "2026-07-01T00:00:00.000Z",
        providers: {},
        models: [
          {
            slug: "a/ok",
            model_name: "ok",
            vendor: "alibaba",
            display_name: "ok",
            pricing: [variant],
          },
          {
            slug: "a/bad",
            model_name: "bad",
            vendor: "alibaba",
            display_name: "bad",
            pricing: [{ ...variant, tracks: [{ label: "x", factor: "2", triggers: [null] }] }],
          },
        ],
      };

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(JSON.stringify(table));

      expect(result.ok).toBe(true);
      expect(result.data?.added).toEqual(["ok"]);
      expect(result.data?.failed).toEqual(["bad"]);
      expect(result.data?.total).toBe(2);
      expect(result.data?.failedReasons).toEqual({ bad: "CPT_CONVERSION_FAILED: malformed_track" });
      expect(createModelPriceMock).toHaveBeenCalledTimes(1);
    });

    it("should fail CPT models with a malformed supported price instead of dropping that charge", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);
      createModelPriceMock.mockImplementation(async (name: string, data: ModelPriceData) =>
        makeMockPrice(name, data, "manual")
      );
      const variant = (completion: string) => ({
        provider: "alibaba",
        official: true,
        source: "test",
        charges: {
          prompt: { unit: "per_M_tokens", price: "1" },
          completion: { unit: "per_M_tokens", price: completion },
        },
      });
      const entry = (name: string, completion: string, aliases: string[] = []) => ({
        slug: `a/${name}`,
        model_name: name,
        vendor: "alibaba",
        display_name: name,
        aliases,
        pricing: [variant(completion)],
      });
      const table = {
        schema: "cchp.pricing-table/v1",
        version: "upload-malformed-value",
        currency: "USD",
        refreshed_at: "2026-07-01T00:00:00.000Z",
        providers: {},
        models: [entry("good", "4"), entry("bad-out", "four", ["bad-out-alias"])],
      };

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(JSON.stringify(table));

      expect(result.ok).toBe(true);
      expect(result.data?.added).toEqual(["good"]);
      expect(result.data?.failed.sort()).toEqual(["bad-out", "bad-out-alias"]);
      expect(result.data?.failedReasons?.["bad-out"]).toBe(
        "CPT_CONVERSION_FAILED: malformed_value"
      );
      expect(result.data?.total).toBe(3);
      expect(createModelPriceMock).toHaveBeenCalledTimes(1);
    });

    it("should still reject invalid top-level dynamic rules in a plain JSON upload", async () => {
      findAllManualPricesMock.mockResolvedValue(new Map());
      findAllLatestPricesMock.mockResolvedValue([]);

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(
        JSON.stringify({
          exported: {
            mode: "chat",
            input_cost_per_token: 0.000001,
            long_context_pricing_tiers: [{ threshold_tokens: -1, input_multiplier: 2 }],
            pricing: {
              vertex: {
                input_cost_per_token: 0.000001,
                time_based_pricing: [{ start: "00:00", end: "08:00", multiplier: 0.5 }],
              },
            },
          },
        })
      );
      expect(result.data?.failed).toEqual(["exported"]);
      expect(result.data?.failedReasons?.exported).toContain("long_context_pricing_tiers[0]");
    });

    it("should reject non-admin users", async () => {
      getSessionMock.mockResolvedValue({ user: { id: 2, role: "user" } });

      const { uploadPriceTable } = await import("@/actions/model-prices");
      const result = await uploadPriceTable(JSON.stringify({ x: { mode: "chat" } }));

      expect(result.ok).toBe(false);
      expect(result.error).toContain("无权限");
      expect(createModelPriceMock).not.toHaveBeenCalled();
    });
  });

  describe("pinModelPricingProviderAsManual", () => {
    it("should pin a cloud provider pricing node as a local manual model price", async () => {
      findLatestPriceByModelAndSourceMock.mockResolvedValue(
        makeMockPrice(
          "gpt-5.5",
          {
            mode: "responses",
            display_name: "GPT-5.5",
            model_family: "gpt",
            pricing: {
              openrouter: {
                input_cost_per_token: 0.0000025,
                output_cost_per_token: 0.000015,
                cache_read_input_token_cost: 2.5e-7,
              },
            },
          },
          "litellm"
        )
      );
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice(
          "gpt-5.5",
          {
            mode: "responses",
            input_cost_per_token: 0.0000025,
            output_cost_per_token: 0.000015,
            cache_read_input_token_cost: 2.5e-7,
            selected_pricing_provider: "openrouter",
          },
          "manual"
        )
      );

      const { pinModelPricingProviderAsManual } = await import("@/actions/model-prices");
      const result = await pinModelPricingProviderAsManual({
        modelName: "gpt-5.5",
        pricingProviderKey: "openrouter",
      });

      expect(result.ok).toBe(true);
      expect(findLatestPriceByModelAndSourceMock).toHaveBeenCalledWith("gpt-5.5", "cloud");
      expect(upsertModelPriceMock).toHaveBeenCalledWith(
        "gpt-5.5",
        expect.objectContaining({
          mode: "responses",
          input_cost_per_token: 0.0000025,
          output_cost_per_token: 0.000015,
          cache_read_input_token_cost: 2.5e-7,
          selected_pricing_provider: "openrouter",
          selected_pricing_source_model: "gpt-5.5",
          selected_pricing_resolution: "manual_pin",
        })
      );
    });

    it("should keep a legacy model-wide request fee when pinning a token-only provider", async () => {
      // 旧版 LiteLLM 记录的顶层按次费用是模型级共享的；运行时解析同样保留（见
      // tests/unit/lib/utils/pricing-resolution.test.ts 的 "provider merge keeps shared top-level
      // request fees and long_context_pricing"）
      findLatestPriceByModelAndSourceMock.mockResolvedValue(
        makeMockPrice("search-model", {
          mode: "chat",
          input_cost_per_token: 0.000001,
          input_cost_per_request: 0.01,
          pricing: {
            openrouter: { input_cost_per_token: 0.0000015, output_cost_per_token: 0.000003 },
          },
        })
      );
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("search-model", { mode: "chat" }, "manual")
      );

      const { pinModelPricingProviderAsManual } = await import("@/actions/model-prices");
      await pinModelPricingProviderAsManual({
        modelName: "search-model",
        pricingProviderKey: "openrouter",
      });
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved.input_cost_per_token).toBe(0.0000015);
      expect(saved.input_cost_per_request).toBe(0.01);
    });

    it("should drop a CPT record's copied request fee when pinning a token-only provider", async () => {
      // CPT 记录的顶层按次费用复制自默认 provider；运行时解析同样不沿用（见
      // tests/unit/lib/utils/pricing-resolution.test.ts 的 "provider merge drops default-provider
      // fees copied into a CPT-converted record"），固化结果与运行时保持一致
      findLatestPriceByModelAndSourceMock.mockResolvedValue(
        makeMockPrice("search-model", {
          mode: "chat",
          price_table_format: "cpt-v1",
          input_cost_per_token: 0.000001,
          input_cost_per_request: 0.01,
          pricing: {
            perplexity: { input_cost_per_token: 0.000001, input_cost_per_request: 0.01 },
            openrouter: { input_cost_per_token: 0.0000015, output_cost_per_token: 0.000003 },
          },
        })
      );
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("search-model", { mode: "chat" }, "manual")
      );

      const { pinModelPricingProviderAsManual } = await import("@/actions/model-prices");
      const result = await pinModelPricingProviderAsManual({
        modelName: "search-model",
        pricingProviderKey: "openrouter",
      });

      expect(result.ok).toBe(true);
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved.input_cost_per_token).toBe(0.0000015);
      expect(saved.output_cost_per_token).toBe(0.000003);
      expect(saved).not.toHaveProperty("input_cost_per_request");
      expect(saved.pricing).toBeUndefined();
      // 固化后是手动价格，不再是镜像默认 provider 的 CPT 记录
      expect(saved.price_table_format).toBeUndefined();
    });

    it("should keep the pinned provider's own request fee", async () => {
      findLatestPriceByModelAndSourceMock.mockResolvedValue(
        makeMockPrice("search-model", {
          mode: "chat",
          input_cost_per_token: 0.000001,
          pricing: {
            perplexity: { input_cost_per_token: 0.000001, input_cost_per_request: 0.01 },
          },
        })
      );
      upsertModelPriceMock.mockResolvedValue(
        makeMockPrice("search-model", { mode: "chat" }, "manual")
      );

      const { pinModelPricingProviderAsManual } = await import("@/actions/model-prices");
      await pinModelPricingProviderAsManual({
        modelName: "search-model",
        pricingProviderKey: "perplexity",
      });
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved.input_cost_per_request).toBe(0.01);
    });

    it("should not leak the default provider's tiers into the pinned provider", async () => {
      findLatestPriceByModelAndSourceMock.mockResolvedValue(
        makeMockPrice("qwen-max", {
          mode: "chat",
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000004,
          input_cost_per_token_above_200k_tokens: 0.000002,
          long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 },
          long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 1.5 }],
          pricing: {
            openrouter: { input_cost_per_token: 0.0000012, output_cost_per_token: 0.0000048 },
          },
        })
      );
      upsertModelPriceMock.mockResolvedValue(makeMockPrice("qwen-max", { mode: "chat" }, "manual"));

      const { pinModelPricingProviderAsManual } = await import("@/actions/model-prices");
      const result = await pinModelPricingProviderAsManual({
        modelName: "qwen-max",
        pricingProviderKey: "openrouter",
      });

      expect(result.ok).toBe(true);
      const saved = upsertModelPriceMock.mock.calls[0][1] as Record<string, unknown>;
      expect(saved.input_cost_per_token).toBe(0.0000012);
      expect(saved.mode).toBe("chat");
      // 与运行时解析一致：模型级 long_context_pricing 共享，provider 级阶梯与 above_200k 不残留
      expect(saved.long_context_pricing).toEqual({ threshold_tokens: 200000, input_multiplier: 2 });
      expect(saved).not.toHaveProperty("long_context_pricing_tiers");
      expect(saved).not.toHaveProperty("input_cost_per_token_above_200k_tokens");
    });
  });
});
