import { describe, expect, it } from "vitest";
import { calculateRequestCost, matchLongContextPricing } from "@/lib/utils/cost-calculation";
import {
  classifyTrack,
  convertCptModelEntry,
  convertCptTable,
  convertCptVariant,
  findMalformedPricingValue,
} from "@/lib/price-sync/cpt-convert";
import type {
  CptModelEntry,
  CptPricingVariant,
  CptProviderInfo,
  CptTable,
  CptTrack,
} from "@/lib/price-sync/cpt-schema";

const PROVIDERS: Record<string, CptProviderInfo> = {
  anthropic: { name: "Anthropic", icon: "anthropic.svg", icon_mono: true },
  openai: { name: "OpenAI", icon: "openai.svg", icon_mono: true },
  google: { name: "Google", icon: "google-color.svg" },
  openrouter: { name: "OpenRouter", icon: "openrouter.svg", icon_mono: true },
};

function claudeVariant(overrides?: Partial<CptPricingVariant>): CptPricingVariant {
  return {
    provider: "anthropic",
    official: true,
    source: "test",
    provider_model_id: "claude-sonnet-4-5-20250929",
    charges: {
      prompt: { unit: "per_M_tokens", price: "3" },
      completion: { unit: "per_M_tokens", price: "15" },
      cache_read: { unit: "per_M_tokens", price: "0.3" },
      cache_write: { unit: "per_M_tokens", price: "3.75" },
      cache_write_1h: { unit: "per_M_tokens", price: "6" },
      web_search: { unit: "per_k_calls", price: "10" },
    },
    tracks: [
      {
        label: ">200K context (1M beta)",
        factor: "1",
        charge_factors: {
          prompt: "2",
          completion: "1.5",
          cache_read: "2",
          cache_write: "2",
          cache_write_1h: "2",
        },
        triggers: [
          {
            kind: "header_matches",
            header: "anthropic-beta",
            pattern: "context-1m-\\d{4}-\\d{2}-\\d{2}",
          },
          { kind: "input_tokens_above", threshold: 200000, inclusive: false },
        ],
      },
      { label: "standard", factor: "1", triggers: [] },
    ],
    ...overrides,
  };
}

describe("convertCptVariant", () => {
  it("converts per_M_tokens charges into per-token fields", () => {
    const node = convertCptVariant(claudeVariant());
    expect(node).not.toBeNull();
    expect(node?.input_cost_per_token).toBeCloseTo(0.000003, 12);
    expect(node?.output_cost_per_token).toBeCloseTo(0.000015, 12);
    expect(node?.cache_read_input_token_cost).toBeCloseTo(3e-7, 12);
    expect(node?.cache_creation_input_token_cost).toBeCloseTo(0.00000375, 12);
    expect(node?.cache_creation_input_token_cost_above_1hr).toBeCloseTo(0.000006, 12);
  });

  it("maps >200K tier tracks to above_200k fields using base price x factor", () => {
    const node = convertCptVariant(claudeVariant());
    expect(node?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.000006, 12);
    expect(node?.output_cost_per_token_above_200k_tokens).toBeCloseTo(0.0000225, 12);
    expect(node?.cache_read_input_token_cost_above_200k_tokens).toBeCloseTo(6e-7, 12);
    expect(node?.cache_creation_input_token_cost_above_200k_tokens).toBeCloseTo(0.0000075, 12);
    expect(node?.cache_creation_input_token_cost_above_1hr_above_200k_tokens).toBeCloseTo(
      0.000012,
      12
    );
  });

  it("maps web_search per_k_calls to search_context_cost_per_query", () => {
    const node = convertCptVariant(claudeVariant());
    expect(node?.search_context_cost_per_query).toEqual({
      search_context_size_low: 0.01,
      search_context_size_medium: 0.01,
      search_context_size_high: 0.01,
    });
  });

  it("maps >272K tier tracks to above_272k fields", () => {
    const node = convertCptVariant({
      provider: "openai",
      official: true,
      source: "test",
      charges: {
        prompt: { unit: "per_M_tokens", price: "1.25" },
        completion: { unit: "per_M_tokens", price: "10" },
      },
      tracks: [
        {
          label: ">272K context",
          factor: "1",
          charge_factors: { prompt: "2", completion: "2" },
          triggers: [{ kind: "input_tokens_above", threshold: 272000 }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });
    expect(node?.input_cost_per_token_above_272k_tokens).toBeCloseTo(0.0000025, 12);
    expect(node?.output_cost_per_token_above_272k_tokens).toBeCloseTo(0.00002, 12);
  });

  it("does not derive tier fields from non-USD or negative base charges", () => {
    const node = convertCptVariant({
      provider: "alibaba-cn",
      official: true,
      source: "test",
      charges: {
        prompt: { unit: "per_M_tokens", price: "10", currency: "CNY" },
        cache_read: { unit: "per_M_tokens", price: "-1" },
        completion: { unit: "per_M_tokens", price: "40" },
      },
      tracks: [
        {
          label: ">200K context",
          factor: "1",
          charge_factors: { prompt: "2", completion: "1.5", cache_read: "2" },
          triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });

    // 基础价与分层价同口径:CNY / 负数维度均不产生计费字段
    expect(node?.input_cost_per_token).toBeUndefined();
    expect(node?.input_cost_per_token_above_200k_tokens).toBeUndefined();
    expect(node?.cache_read_input_token_cost_above_200k_tokens).toBeUndefined();
    expect(node?.output_cost_per_token_above_200k_tokens).toBeCloseTo(0.00006, 12);
  });

  it("maps priority service tier tracks to priority fields", () => {
    const node = convertCptVariant({
      provider: "openai",
      official: true,
      source: "test",
      charges: {
        prompt: { unit: "per_M_tokens", price: "2" },
        completion: { unit: "per_M_tokens", price: "8" },
        cache_read: { unit: "per_M_tokens", price: "0.5" },
      },
      tracks: [
        {
          label: "priority",
          factor: "2",
          triggers: [{ kind: "body_matches", field: "service_tier", pattern: "^priority$" }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });
    expect(node?.input_cost_per_token_priority).toBeCloseTo(0.000004, 12);
    expect(node?.output_cost_per_token_priority).toBeCloseTo(0.000016, 12);
    expect(node?.cache_read_input_token_cost_priority).toBeCloseTo(0.000001, 12);
  });

  it("skips unsupported tracks (batch/flex) without failing", () => {
    const node = convertCptVariant({
      provider: "google",
      official: true,
      source: "test",
      charges: { prompt: { unit: "per_M_tokens", price: "1.25" } },
      tracks: [
        {
          label: "batch",
          factor: "0.5",
          triggers: [{ kind: "endpoint_matches", pattern: "^batch\\." }],
        },
        {
          label: "flex",
          factor: "0.5",
          triggers: [{ kind: "body_matches", field: "service_tier", pattern: "^flex$" }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });
    expect(node?.input_cost_per_token).toBeCloseTo(0.00000125, 12);
    expect(node?.input_cost_per_token_priority).toBeUndefined();
  });

  it("ignores bogus giant thresholds", () => {
    const node = convertCptVariant({
      provider: "google",
      official: true,
      source: "test",
      charges: { prompt: { unit: "per_M_tokens", price: "1.25" } },
      tracks: [
        {
          label: ">200000000K context",
          factor: "1",
          charge_factors: { prompt: "2" },
          triggers: [{ kind: "input_tokens_above", threshold: 200000000000, inclusive: true }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });
    expect(node?.input_cost_per_token_above_200k_tokens).toBeUndefined();
  });

  it("applies default-track factor to base prices", () => {
    const node = convertCptVariant({
      provider: "openai",
      official: false,
      source: "test",
      charges: { prompt: { unit: "per_M_tokens", price: "10" } },
      tracks: [{ label: "standard", factor: "0.5", triggers: [] }],
    });
    expect(node?.input_cost_per_token).toBeCloseTo(0.000005, 12);
  });

  it("converts per_image and per_request charges", () => {
    const node = convertCptVariant({
      provider: "openai",
      official: true,
      source: "test",
      charges: {
        image_output: { unit: "per_image", price: "0.04" },
        image_input: { unit: "per_M_tokens", price: "5" },
        request: { unit: "per_request", price: "0.002" },
      },
      tracks: null,
    });
    expect(node?.output_cost_per_image).toBeCloseTo(0.04, 12);
    expect(node?.input_cost_per_image_token).toBeCloseTo(0.000005, 12);
    expect(node?.input_cost_per_request).toBeCloseTo(0.002, 12);
  });

  it("skips non-USD currency charges", () => {
    const node = convertCptVariant({
      provider: "alibaba-cn",
      official: true,
      source: "test",
      charges: {
        prompt: { unit: "per_M_tokens", price: "2", currency: "CNY" },
      },
      tracks: null,
    });
    expect(node).toBeNull();
  });

  it("returns null when no billable charge exists", () => {
    const node = convertCptVariant({
      provider: "x",
      official: false,
      source: "test",
      charges: { cache_storage: { unit: "per_M_tokens_per_hour", price: "4.5" } },
      tracks: null,
    });
    expect(node).toBeNull();
  });
});

function claudeEntry(overrides?: Partial<CptModelEntry>): CptModelEntry {
  return {
    slug: "anthropic/claude-sonnet-4-5",
    model_name: "claude-sonnet-4-5",
    vendor: "anthropic",
    display_name: "Claude Sonnet 4.5",
    aliases: ["claude-sonnet-4-5-20250929", "anthropic/claude-sonnet-4-5"],
    family: "claude-sonnet",
    model_type: "chat",
    max_input_tokens: 200000,
    max_output_tokens: 64000,
    capabilities: {
      function_calling: true,
      prompt_caching: true,
      vision: true,
      reasoning: true,
      structured_output: true,
    },
    pricing: [
      claudeVariant(),
      {
        provider: "openrouter",
        official: false,
        source: "test",
        charges: {
          prompt: { unit: "per_M_tokens", price: "3.3" },
          completion: { unit: "per_M_tokens", price: "16.5" },
        },
        tracks: null,
      },
    ],
    ...overrides,
  };
}

describe("GPT-family explicit 200K tracks", () => {
  const priority = { kind: "body_matches" as const, field: "service_tier", pattern: "priority" };
  const gptVariant = (extraTracks: CptTrack[] = []): CptPricingVariant => ({
    provider: "openai",
    official: true,
    source: "test",
    charges: {
      prompt: { unit: "per_M_tokens", price: "2" },
      completion: { unit: "per_M_tokens", price: "8" },
      cache_read: { unit: "per_M_tokens", price: "0.2" },
      image_input: { unit: "per_M_tokens", price: "3" },
    },
    tracks: [
      { label: "standard", factor: "1", triggers: [] },
      {
        label: ">200K",
        factor: "2",
        triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
      },
      {
        label: "priority >200K",
        factor: "4",
        triggers: [{ kind: "input_tokens_above", threshold: 200000 }, priority],
      },
      ...extraTracks,
    ],
  });
  const gptEntry = (family: string, variant: CptPricingVariant): CptModelEntry => ({
    ...claudeEntry(),
    slug: "openai/gpt-x",
    model_name: "gpt-x",
    vendor: "openai",
    family,
    pricing: [variant],
  });

  it("emits a structured 200000 tier with priority prices instead of flat 200K fields", () => {
    for (const family of ["gpt", "gpt-pro"]) {
      const priceData = convertCptModelEntry(gptEntry(family, gptVariant()), PROVIDERS);
      expect(priceData?.input_cost_per_token_above_200k_tokens).toBeUndefined();
      expect(priceData?.input_cost_per_token_above_200k_tokens_priority).toBeUndefined();
      const tiers = priceData?.long_context_pricing_tiers as Array<Record<string, number>>;
      expect(tiers).toHaveLength(1);
      expect(tiers[0].threshold_tokens).toBe(200000);
      expect(tiers[0].input_cost_per_token).toBeCloseTo(0.000004, 12);
      expect(tiers[0].output_cost_per_token).toBeCloseTo(0.000016, 12);
      expect(tiers[0].input_cost_per_token_priority).toBeCloseTo(0.000008, 12);
      expect(tiers[0].cache_read_input_token_cost_priority).toBeCloseTo(0.0000008, 12);
      expect(tiers[0].input_cost_per_image_token).toBeCloseTo(0.000006, 12);
      // provider 节点与顶层一致
      expect(priceData?.pricing?.openai.long_context_pricing_tiers).toEqual(tiers);
    }
  });

  it("keeps flat 200K fields when the variant also has a 272K flat track", () => {
    const variant = gptVariant([
      {
        label: ">272K",
        factor: "3",
        triggers: [{ kind: "input_tokens_above", threshold: 272000 }],
      },
    ]);
    const priceData = convertCptModelEntry(gptEntry("gpt", variant), PROVIDERS);
    // 平铺字段保留;图片溢价写成同阈值的图片档位
    expect(priceData?.long_context_pricing_tiers).toEqual([
      { threshold_tokens: 200000, input_cost_per_image_token: 0.000006 },
      { threshold_tokens: 272000, input_cost_per_image_token: 0.000009 },
    ]);
    expect(priceData?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.000004, 12);
    expect(priceData?.input_cost_per_token_above_200k_tokens_priority).toBeCloseTo(0.000008, 12);
    expect(priceData?.input_cost_per_token_above_272k_tokens).toBeCloseTo(0.000006, 12);
  });

  it("still emits the structured tier when the 272K track has an invalid factor", () => {
    const variant = gptVariant([
      {
        label: ">272K",
        factor: "not-a-number",
        triggers: [{ kind: "input_tokens_above", threshold: 272000 }],
      },
    ]);
    const priceData = convertCptModelEntry(gptEntry("gpt", variant), PROVIDERS);
    expect(priceData?.input_cost_per_token_above_200k_tokens).toBeUndefined();
    expect(priceData?.input_cost_per_token_above_272k_tokens).toBeUndefined();
    const tiers = priceData?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].threshold_tokens).toBe(200000);
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.000004, 12);
  });

  it("still emits the structured tier when the only 272K track is priority-only", () => {
    const variant = gptVariant([
      {
        label: "priority >272K",
        factor: "6",
        triggers: [{ kind: "input_tokens_above", threshold: 272000 }, priority],
      },
    ]);
    const priceData = convertCptModelEntry(gptEntry("gpt", variant), PROVIDERS);
    expect(priceData?.input_cost_per_token_above_200k_tokens).toBeUndefined();
    const tiers = priceData?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].threshold_tokens).toBe(200000);
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.000004, 12);
    expect(priceData?.input_cost_per_token_above_272k_tokens_priority).toBeCloseTo(0.000012, 12);
  });

  it("keeps flat 200K fields for other families", () => {
    const priceData = convertCptModelEntry(gptEntry("claude-sonnet", gptVariant()), PROVIDERS);
    expect(priceData?.long_context_pricing_tiers).toEqual([
      { threshold_tokens: 200000, input_cost_per_image_token: 0.000006 },
    ]);
    expect(priceData?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.000004, 12);
  });
});

describe("convertCptModelEntry", () => {
  it("uses the first official variant for top-level fields", () => {
    const priceData = convertCptModelEntry(claudeEntry(), PROVIDERS);
    expect(priceData).not.toBeNull();
    expect(priceData?.input_cost_per_token).toBeCloseTo(0.000003, 12);
    expect(priceData?.official_pricing_provider).toBe("anthropic");
    expect(priceData?.mode).toBe("chat");
    expect(priceData?.display_name).toBe("Claude Sonnet 4.5");
  });

  it("keeps per-provider pricing map with official flags", () => {
    const priceData = convertCptModelEntry(claudeEntry(), PROVIDERS);
    expect(Object.keys(priceData?.pricing ?? {})).toEqual(["anthropic", "openrouter"]);
    expect(priceData?.pricing?.anthropic.official).toBe(true);
    expect(priceData?.pricing?.openrouter.official).toBeUndefined();
    expect(priceData?.pricing?.openrouter.input_cost_per_token).toBeCloseTo(0.0000033, 12);
    expect(priceData?.providers).toEqual(["anthropic", "openrouter"]);
  });

  it("carries cloud metadata: vendor, slug, aliases, icon, capabilities, limits", () => {
    const priceData = convertCptModelEntry(claudeEntry(), PROVIDERS);
    expect(priceData?.vendor).toBe("anthropic");
    expect(priceData?.slug).toBe("anthropic/claude-sonnet-4-5");
    expect(priceData?.aliases).toContain("claude-sonnet-4-5-20250929");
    expect(priceData?.vendor_icon).toBe("anthropic.svg");
    expect(priceData?.vendor_icon_mono).toBe(true);
    expect(priceData?.supports_function_calling).toBe(true);
    expect(priceData?.supports_tool_choice).toBe(true);
    expect(priceData?.supports_prompt_caching).toBe(true);
    expect(priceData?.supports_vision).toBe(true);
    expect(priceData?.supports_response_schema).toBe(true);
    expect(priceData?.max_input_tokens).toBe(200000);
    expect(priceData?.max_output_tokens).toBe(64000);
    expect(priceData?.model_family).toBe("claude-sonnet");
  });

  it("carries input/output modalities as string arrays", () => {
    const priceData = convertCptModelEntry(
      claudeEntry({
        modalities: {
          input: ["text", "image", 3 as unknown as string, " "],
          output: ["text"],
        },
      }),
      PROVIDERS
    );
    expect(priceData?.modalities).toEqual({ input: ["text", "image"], output: ["text"] });
  });

  it("omits modalities when the cloud entry has none or only invalid values", () => {
    expect(convertCptModelEntry(claudeEntry(), PROVIDERS)?.modalities).toBeUndefined();
    const invalid = convertCptModelEntry(
      claudeEntry({ modalities: { input: "text" as unknown as string[] } }),
      PROVIDERS
    );
    expect(invalid?.modalities).toBeUndefined();
  });

  it("falls back to the first variant when no official variant exists", () => {
    const entry = claudeEntry({
      pricing: [
        {
          provider: "openrouter",
          official: false,
          source: "test",
          charges: { prompt: { unit: "per_M_tokens", price: "5" } },
          tracks: null,
        },
      ],
    });
    const priceData = convertCptModelEntry(entry, PROVIDERS);
    expect(priceData?.input_cost_per_token).toBeCloseTo(0.000005, 12);
    expect(priceData?.official_pricing_provider).toBeNull();
  });

  it("maps model_type null to chat and image to image_generation", () => {
    expect(convertCptModelEntry(claudeEntry({ model_type: null }), PROVIDERS)?.mode).toBe("chat");
    expect(convertCptModelEntry(claudeEntry({ model_type: "image" }), PROVIDERS)?.mode).toBe(
      "image_generation"
    );
    expect(convertCptModelEntry(claudeEntry({ model_type: "embedding" }), PROVIDERS)?.mode).toBe(
      "embedding"
    );
  });

  it("returns null when every variant is unbillable", () => {
    const entry = claudeEntry({
      pricing: [
        {
          provider: "x",
          official: true,
          source: "test",
          charges: {},
          tracks: null,
        },
      ],
    });
    expect(convertCptModelEntry(entry, PROVIDERS)).toBeNull();
  });

  it("keys regional variants separately", () => {
    const entry = claudeEntry({
      pricing: [
        claudeVariant(),
        claudeVariant({ provider: "amazon-bedrock", official: false, region: "us-east-1" }),
      ],
    });
    const priceData = convertCptModelEntry(entry, PROVIDERS);
    expect(Object.keys(priceData?.pricing ?? {})).toContain("amazon-bedrock@us-east-1");
  });
});

describe("convertCptTable", () => {
  function table(models: CptModelEntry[]): CptTable {
    return {
      schema: "cchp.pricing-table/v1",
      version: "v1",
      currency: "USD",
      refreshed_at: "2026-07-01T00:00:00.000Z",
      models,
      providers: PROVIDERS,
    };
  }

  it("keys models by bare model_name and aggregates vendors", () => {
    const converted = convertCptTable(
      table([
        claudeEntry(),
        claudeEntry({
          slug: "openai/gpt-5.5",
          model_name: "gpt-5.5",
          vendor: "openai",
          display_name: "GPT-5.5",
          pricing: [
            {
              provider: "openai",
              official: true,
              source: "test",
              charges: { prompt: { unit: "per_M_tokens", price: "1.25" } },
              tracks: null,
            },
          ],
        }),
      ])
    );

    expect(Object.keys(converted.models).sort()).toEqual([
      "anthropic/claude-sonnet-4-5",
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "gpt-5.5",
    ]);
    expect(converted.version).toBe("v1");
    expect(converted.vendors.map((v) => v.vendor).sort()).toEqual(["anthropic", "openai"]);
    const anthropicVendor = converted.vendors.find((v) => v.vendor === "anthropic");
    expect(anthropicVendor?.name).toBe("Anthropic");
    expect(anthropicVendor?.icon).toBe("anthropic.svg");
    expect(anthropicVendor?.modelCount).toBe(1);
  });

  it("resolves bare-name collisions preferring official pricing over 'other' vendor", () => {
    const officialEntry = claudeEntry({
      slug: "mistral/mistral-7b-instruct",
      model_name: "mistral-7b-instruct",
      vendor: "mistral",
      display_name: "Mistral 7B",
      aliases: [],
      pricing: [
        {
          provider: "mistral",
          official: true,
          source: "test",
          charges: { prompt: { unit: "per_M_tokens", price: "0.25" } },
          tracks: null,
        },
      ],
    });
    const otherEntry = claudeEntry({
      slug: "other/mistral-7b-instruct",
      model_name: "mistral-7b-instruct",
      vendor: "other",
      display_name: "Mistral 7B (community)",
      aliases: [],
      pricing: [
        {
          provider: "openrouter",
          official: false,
          source: "test",
          charges: { prompt: { unit: "per_M_tokens", price: "0.3" } },
          tracks: null,
        },
      ],
    });

    const converted = convertCptTable(table([otherEntry, officialEntry]));
    expect(Object.keys(converted.models)).toEqual(["mistral-7b-instruct"]);
    expect(converted.models["mistral-7b-instruct"].vendor).toBe("mistral");
  });

  it("expands aliases into standalone model entries sharing the canonical price data", () => {
    const converted = convertCptTable(table([claudeEntry()]));

    const canonical = converted.models["claude-sonnet-4-5"];
    const aliasRow = converted.models["claude-sonnet-4-5-20250929"];
    expect(aliasRow).toBeDefined();
    expect(aliasRow.input_cost_per_token).toBe(canonical.input_cost_per_token);
    expect(aliasRow.display_name).toBe(canonical.display_name);
    expect(converted.models["anthropic/claude-sonnet-4-5"]).toBeDefined();

    // vendors 统计仍按 canonical 模型计数
    expect(converted.vendors.find((v) => v.vendor === "anthropic")?.modelCount).toBe(1);
  });

  it("does not let an alias override another canonical model", () => {
    const dated = claudeEntry({
      slug: "anthropic/claude-sonnet-4-5-20250929",
      model_name: "claude-sonnet-4-5-20250929",
      display_name: "Claude Sonnet 4.5 (2025-09-29)",
      aliases: [],
      pricing: [claudeVariant({ charges: { prompt: { unit: "per_M_tokens", price: "99" } } })],
    });
    const converted = convertCptTable(table([claudeEntry(), dated]));

    // claude-sonnet-4-5 的 alias 与 dated 的 canonical 名相同,canonical 数据保留
    expect(converted.models["claude-sonnet-4-5-20250929"].input_cost_per_token).toBeCloseTo(
      0.000099,
      12
    );
  });

  it("skips dangerous alias names", () => {
    const converted = convertCptTable(table([claudeEntry({ aliases: ["__proto__", "ok-alias"] })]));
    expect(Object.keys(converted.models).sort()).toEqual(["claude-sonnet-4-5", "ok-alias"]);
  });

  it("skips dangerous model names", () => {
    const converted = convertCptTable(
      table([claudeEntry({ slug: "x/__proto__", model_name: "__proto__", vendor: "other" })])
    );
    expect(Object.keys(converted.models)).toEqual([]);
  });
});

describe("convertCptVariant custom long-context tiers", () => {
  const base = {
    provider: "alibaba",
    official: true,
    source: "test",
    charges: {
      prompt: { unit: "per_M_tokens", price: "0.4" },
      completion: { unit: "per_M_tokens", price: "1.2" },
      cache_read: { unit: "per_M_tokens", price: "0.08" },
    },
  } as const satisfies Omit<CptPricingVariant, "tracks">;

  it("maps non-200K/272K thresholds to long_context_pricing_tiers sorted by threshold", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: ">128K",
          factor: "3",
          triggers: [{ kind: "input_tokens_above", threshold: 128000 }],
        },
        {
          label: ">=32K",
          factor: "2",
          charge_factors: { completion: "2.5" },
          triggers: [{ kind: "input_tokens_above", threshold: 32000, inclusive: true }],
        },
        { label: "standard", factor: "1", triggers: [] },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers.map((tier) => tier.threshold_tokens)).toEqual([31999, 128000]);
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.0000008, 12);
    expect(tiers[0].output_cost_per_token).toBeCloseTo(0.000003, 12);
    expect(tiers[1].cache_read_input_token_cost).toBeCloseTo(0.00000024, 12);
    expect(node?.input_cost_per_token_above_200k_tokens).toBeUndefined();
  });

  it("skips giant thresholds", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: "bogus",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 5_000_000_000 }],
        },
      ],
    });
    expect(node?.long_context_pricing_tiers).toBeUndefined();
    expect(node?.input_cost_per_token).toBeCloseTo(0.0000004, 12);
  });

  it("maps only exact 200K/272K thresholds to the flat slots, others to custom tiers", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: ">200K",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
        },
        {
          label: ">=200K",
          factor: "3",
          triggers: [{ kind: "input_tokens_above", threshold: 200000, inclusive: true }],
        },
        {
          label: ">200001",
          factor: "3",
          triggers: [{ kind: "input_tokens_above", threshold: 200001 }],
        },
        {
          label: "priority >=272K",
          factor: "4",
          triggers: [
            { kind: "input_tokens_above", threshold: 272000, inclusive: true },
            { kind: "body_matches", field: "service_tier", pattern: "^priority$" },
          ],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers.map((tier) => tier.threshold_tokens)).toEqual([199999, 200001, 271999]);
    expect(node?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.0000008, 12);
    expect(node?.input_cost_per_token_above_272k_tokens_priority).toBeUndefined();
    // >=272K 的 priority 轨道成为 271999 档位的 *_priority 价格
    expect(tiers[2].input_cost_per_token_priority).toBeCloseTo(0.0000016, 12);
    expect(tiers[2].input_cost_per_token).toBeUndefined();
  });

  it("merges priority prices of a custom-threshold track into the tier at the same threshold", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: "priority >64K",
          factor: "4",
          charge_factors: { completion: "5" },
          triggers: [
            { kind: "input_tokens_above", threshold: 64000 },
            { kind: "body_matches", field: "service_tier", pattern: "^priority$" },
          ],
        },
        {
          label: ">64K",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
        },
        {
          label: "priority >64K duplicate",
          factor: "9",
          triggers: [
            { kind: "input_tokens_above", threshold: 64000 },
            { kind: "body_matches", field: "service_tier", pattern: "priority" },
          ],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers).toHaveLength(1);
    expect(tiers[0].threshold_tokens).toBe(64000);
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.0000008, 12);
    expect(tiers[0].input_cost_per_token_priority).toBeCloseTo(0.0000016, 12);
    expect(tiers[0].output_cost_per_token_priority).toBeCloseTo(0.000006, 12);
    expect(tiers[0].cache_read_input_token_cost_priority).toBeCloseTo(0.00000032, 12);
    // priority 档位没有 cache_write 的 priority 字段
    expect(Object.keys(tiers[0]).some((key) => key.startsWith("cache_creation"))).toBe(false);
  });

  it("carries per_M_tokens image prices into custom tiers, not priority prices", () => {
    const node = convertCptVariant({
      ...base,
      charges: {
        ...base.charges,
        image_input: { unit: "per_M_tokens", price: "1" },
        image_output: { unit: "per_M_tokens", price: "30" },
      },
      tracks: [
        {
          label: ">64K",
          factor: "2",
          charge_factors: { image_output: "3" },
          triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
        },
        {
          label: "priority >64K",
          factor: "4",
          triggers: [
            { kind: "input_tokens_above", threshold: 64000 },
            { kind: "body_matches", field: "service_tier", pattern: "priority" },
          ],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].input_cost_per_image_token).toBeCloseTo(0.000002, 12);
    expect(tiers[0].output_cost_per_image_token).toBeCloseTo(0.00009, 12);
    expect(tiers[0].input_cost_per_token_priority).toBeCloseTo(0.0000016, 12);
    expect(
      Object.keys(tiers[0]).some((key) => key.includes("image") && key.endsWith("priority"))
    ).toBe(false);
  });

  it("does not carry per-image (scalar) charges into custom tiers", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges, image_output: { unit: "per_image", price: "0.04" } },
      tracks: [
        {
          label: ">64K",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].output_cost_per_image_token).toBeUndefined();
    expect(node?.output_cost_per_image).toBe(0.04);
  });

  it("ignores tier prices whose charge unit is not per_M_tokens", () => {
    const node = convertCptVariant({
      ...base,
      charges: {
        ...base.charges,
        cache_write: { unit: "per_image", price: "5" },
      },
      tracks: [
        {
          label: ">64K",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
        },
        {
          label: ">200K",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].cache_creation_input_token_cost).toBeUndefined();
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.0000008, 12);
    expect(node?.cache_creation_input_token_cost_above_200k_tokens).toBeUndefined();
  });

  it("deduplicates custom tiers by threshold, keeping the first track", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: ">128K a",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 128000 }],
        },
        {
          label: ">=128001",
          factor: "5",
          triggers: [{ kind: "input_tokens_above", threshold: 128001, inclusive: true }],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers).toHaveLength(1);
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.0000008, 12);
  });

  it("uses the strictest of several AND-ed thresholds", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: ">32K and >64K",
          factor: "2",
          triggers: [
            { kind: "input_tokens_above", threshold: 64000 },
            { kind: "input_tokens_above", threshold: 32000 },
          ],
        },
        {
          label: ">128K and >200K",
          factor: "4",
          triggers: [
            { kind: "input_tokens_above", threshold: 128000 },
            { kind: "input_tokens_above", threshold: 200000 },
          ],
        },
      ],
    });
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers.map((tier) => tier.threshold_tokens)).toEqual([64000]);
    expect(node?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.0000016, 12);
  });
});

describe("classifyTrack", () => {
  const track = (triggers: CptTrack["triggers"]): CptTrack => ({
    label: "t",
    factor: "2",
    triggers,
  });

  it("accepts the context-1m beta header as an auxiliary condition", () => {
    const header = {
      kind: "header_matches" as const,
      header: "Anthropic-Beta",
      pattern: "context-1m-\\d{4}",
    };
    expect(
      classifyTrack(track([header, { kind: "input_tokens_above", threshold: 200000 }]))
    ).toEqual({ kind: "tier", tier: "200k" });
    expect(
      classifyTrack(track([header, { kind: "input_tokens_above", threshold: 64000 }]))
    ).toEqual({ kind: "custom_tier", thresholdTokens: 64000, priority: false });
    expect(classifyTrack(track([header]))).toEqual({
      kind: "unsupported",
      reason: "no_billing_trigger",
    });
  });

  it("skips tracks restricted by other headers or unknown triggers, with a reason", () => {
    expect(
      classifyTrack(
        track([
          { kind: "header_matches", header: "x-region", pattern: "eu" },
          { kind: "input_tokens_above", threshold: 200000 },
        ])
      )
    ).toEqual({ kind: "unsupported", reason: "restricting_header" });
    expect(classifyTrack(track([{ kind: "endpoint_matches", pattern: "/batch" }]))).toEqual({
      kind: "unsupported",
      reason: "unknown_trigger",
    });
    expect(classifyTrack(track([{ kind: "input_tokens_above", threshold: 0 }]))).toEqual({
      kind: "unsupported",
      reason: "invalid_threshold",
    });
  });

  it("classifies custom thresholds combined with priority as priority custom tiers", () => {
    const priority = { kind: "body_matches" as const, field: "service_tier", pattern: "priority" };
    expect(
      classifyTrack(track([priority, { kind: "input_tokens_above", threshold: 64000 }]))
    ).toEqual({ kind: "custom_tier", thresholdTokens: 64000, priority: true });
    expect(
      classifyTrack(track([priority, { kind: "input_tokens_above", threshold: 272000 }]))
    ).toEqual({ kind: "priority_tier", tier: "272k" });
    expect(
      classifyTrack(
        track([priority, { kind: "input_tokens_above", threshold: 272000, inclusive: true }])
      )
    ).toEqual({ kind: "custom_tier", thresholdTokens: 271999, priority: true });
    expect(
      classifyTrack(track([{ kind: "input_tokens_above", threshold: 200001, inclusive: true }]))
    ).toEqual({ kind: "tier", tier: "200k" });
    expect(classifyTrack(track([priority]))).toEqual({ kind: "priority" });
  });
});

describe("flat 200K/272K tracks with image-token premiums", () => {
  const imageVariant = (threshold: number, textCharges = true): CptPricingVariant => ({
    provider: "anthropic",
    official: true,
    source: "test",
    charges: {
      ...(textCharges
        ? {
            prompt: { unit: "per_M_tokens", price: "2" },
            completion: { unit: "per_M_tokens", price: "8" },
          }
        : {}),
      image_input: { unit: "per_M_tokens", price: "3" },
      image_output: { unit: "per_M_tokens", price: "30" },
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
  const entry = (variant: CptPricingVariant): CptModelEntry => ({
    ...claudeEntry(),
    family: "claude-sonnet",
    pricing: [variant],
  });

  it.each([
    [200000, "input_cost_per_token_above_200k_tokens", 210000],
    [272000, "input_cost_per_token_above_272k_tokens", 280000],
  ] as const)(
    "keeps flat text prices and adds an image-only tier at %i, billed together",
    (threshold, flatField, inputTokens) => {
      const priceData = convertCptModelEntry(entry(imageVariant(threshold)), PROVIDERS);
      expect(priceData?.[flatField]).toBeCloseTo(0.000004, 12);
      expect(priceData?.long_context_pricing_tiers).toEqual([
        {
          threshold_tokens: threshold,
          input_cost_per_image_token: 0.000006,
          output_cost_per_image_token: 0.00006,
        },
      ]);

      const usage = {
        input_tokens: inputTokens,
        input_image_tokens: 1000,
        output_image_tokens: 100,
      };
      const match = matchLongContextPricing(usage, priceData!);
      const cost = calculateRequestCost(usage, priceData!, {
        longContextPricing: match?.pricing ?? null,
      });
      // 文字按平铺 2x 价,图片按档位 2x 图片价
      const expected = inputTokens * 0.000004 + 1000 * 0.000006 + 100 * 0.00006;
      expect(Number(cost.toString())).toBeCloseTo(expected, 10);

      // 未越过阈值时按基础价
      const small = { input_tokens: 1000, input_image_tokens: 1000 };
      const smallMatch = matchLongContextPricing(small, priceData!);
      const smallCost = calculateRequestCost(small, priceData!, {
        longContextPricing: smallMatch?.pricing ?? null,
      });
      expect(Number(smallCost.toString())).toBeCloseTo(1000 * 0.000002 + 1000 * 0.000003, 10);
    }
  );

  it("keeps the tier for an image-only model", () => {
    const node = convertCptVariant(imageVariant(200000, false));
    expect(node).not.toBeNull();
    expect(node?.input_cost_per_image_token).toBeCloseTo(0.000003, 12);
    expect(node?.long_context_pricing_tiers).toEqual([
      {
        threshold_tokens: 200000,
        input_cost_per_image_token: 0.000006,
        output_cost_per_image_token: 0.00006,
      },
    ]);
  });

  it("marks converted records as CPT so provider-node overlays clear copied fees", () => {
    const priceData = convertCptModelEntry(entry(imageVariant(200000)), PROVIDERS);
    expect(priceData?.price_table_format).toBe("cpt-v1");
  });
});

describe("charge currency resolution", () => {
  const variant = (charges: CptPricingVariant["charges"]): CptPricingVariant => ({
    provider: "deepseek",
    official: true,
    source: "test",
    charges,
    tracks: [
      { label: "standard", factor: "1", triggers: [] },
      {
        label: ">64K",
        factor: "2",
        triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
      },
    ],
  });

  it("rejects charges without their own currency when the table default is not USD", () => {
    const node = convertCptVariant(
      variant({
        prompt: { unit: "per_M_tokens", price: "10" },
        completion: { unit: "per_M_tokens", price: "20" },
        web_search: { unit: "per_k_calls", price: "5" },
      }),
      { defaultCurrency: "CNY" }
    );
    expect(node).toBeNull();
  });

  it("uses a charge's own currency over the table default", () => {
    const node = convertCptVariant(
      variant({
        prompt: { unit: "per_M_tokens", price: "1", currency: "USD" },
        completion: { unit: "per_M_tokens", price: "20" },
      }),
      { defaultCurrency: "CNY" }
    );
    expect(node?.input_cost_per_token).toBeCloseTo(0.000001, 12);
    expect(node?.output_cost_per_token).toBeUndefined();
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].input_cost_per_token).toBeCloseTo(0.000002, 12);
    expect(tiers[0].output_cost_per_token).toBeUndefined();

    const usdCharge = convertCptVariant(
      variant({ prompt: { unit: "per_M_tokens", price: "1", currency: "usd" } })
    );
    expect(usdCharge?.input_cost_per_token).toBeCloseTo(0.000001, 12);
    const cnyCharge = convertCptVariant(
      variant({ prompt: { unit: "per_M_tokens", price: "1", currency: "CNY" } })
    );
    expect(cnyCharge).toBeNull();
  });

  it("applies the table currency in convertCptTable", () => {
    const converted = convertCptTable({
      schema: "cchp.pricing-table/v1",
      version: "v1",
      currency: "CNY",
      refreshed_at: "2026-07-01T00:00:00.000Z",
      providers: PROVIDERS,
      models: [
        {
          ...claudeEntry(),
          model_name: "cny-model",
          aliases: [],
          pricing: [variant({ prompt: { unit: "per_M_tokens", price: "10" } })],
        },
        {
          ...claudeEntry(),
          model_name: "usd-model",
          aliases: [],
          pricing: [variant({ prompt: { unit: "per_M_tokens", price: "1", currency: "USD" } })],
        },
      ],
    });
    expect(Object.keys(converted.models)).toEqual(["usd-model"]);
  });
});

describe("track precedence, malformed data and aliases", () => {
  const base = {
    provider: "anthropic",
    official: true,
    source: "test",
    charges: {
      prompt: { unit: "per_M_tokens", price: "2" },
      completion: { unit: "per_M_tokens", price: "8" },
      cache_read: { unit: "per_M_tokens", price: "0.2" },
      image_input: { unit: "per_M_tokens", price: "3" },
    },
  } as const satisfies Omit<CptPricingVariant, "tracks">;

  it("keeps the whole first track when normalized thresholds collide", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        {
          label: ">200000",
          factor: "2",
          triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
        },
        {
          label: ">=200001",
          factor: "3",
          triggers: [{ kind: "input_tokens_above", threshold: 200001, inclusive: true }],
        },
        {
          label: "priority",
          factor: "4",
          triggers: [{ kind: "body_matches", field: "service_tier", pattern: "priority" }],
        },
        {
          label: "priority again",
          factor: "9",
          triggers: [{ kind: "body_matches", field: "service_tier", pattern: "priority" }],
        },
      ],
    });
    expect(node?.input_cost_per_token_above_200k_tokens).toBeCloseTo(0.000004, 12);
    expect(node?.output_cost_per_token_above_200k_tokens).toBeCloseTo(0.000016, 12);
    expect(node?.cache_read_input_token_cost_above_200k_tokens).toBeCloseTo(0.0000004, 12);
    expect(node?.long_context_pricing_tiers).toEqual([
      { threshold_tokens: 200000, input_cost_per_image_token: 0.000006 },
    ]);
    expect(node?.input_cost_per_token_priority).toBeCloseTo(0.000008, 12);
  });

  it("does not treat malformed tracks as the default track", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        null as never,
        { label: "missing", factor: "5" } as never,
        { label: "null trigger", factor: "5", triggers: [null] } as never,
      ],
    });
    // 基础价不被畸形轨道的 factor 改写
    expect(node?.input_cost_per_token).toBeCloseTo(0.000002, 12);
    expect(node?.long_context_pricing_tiers).toBeUndefined();
  });

  it("rejects negative factors on default, priority and tier tracks", () => {
    const node = convertCptVariant({
      ...base,
      charges: { ...base.charges },
      tracks: [
        { label: "standard", factor: "1", charge_factors: { prompt: "-1" }, triggers: [] },
        {
          label: "priority",
          factor: "-2",
          triggers: [{ kind: "body_matches", field: "service_tier", pattern: "priority" }],
        },
        {
          label: ">64K",
          factor: "2",
          charge_factors: { completion: "-3" },
          triggers: [{ kind: "input_tokens_above", threshold: 64000 }],
        },
      ],
    });
    expect(node?.input_cost_per_token).toBeUndefined();
    expect(node?.output_cost_per_token).toBeCloseTo(0.000008, 12);
    expect(node?.input_cost_per_token_priority).toBeUndefined();
    const tiers = node?.long_context_pricing_tiers as Array<Record<string, number>>;
    expect(tiers[0].output_cost_per_token).toBeUndefined();
    for (const value of Object.values(node ?? {})) {
      if (typeof value === "number") expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it("skips prototype-polluting provider names", () => {
    const priceData = convertCptModelEntry(
      {
        ...claudeEntry(),
        pricing: [
          { ...claudeVariant(), provider: "__proto__", official: false },
          { ...claudeVariant(), provider: "constructor", official: false },
          claudeVariant(),
        ],
      },
      PROVIDERS
    );
    expect(Object.keys(priceData?.pricing ?? {})).toEqual(["anthropic"]);
    expect(Object.getPrototypeOf(priceData?.pricing)).toBe(Object.prototype);
  });

  it("trims and deduplicates aliases so they cannot overwrite canonical models", () => {
    const converted = convertCptTable({
      schema: "cchp.pricing-table/v1",
      version: "v1",
      currency: "USD",
      refreshed_at: "2026-07-01T00:00:00.000Z",
      providers: PROVIDERS,
      models: [
        claudeEntry({ model_name: "model-a", aliases: [" model-b ", "model-a ", " a1", "a1"] }),
        claudeEntry({ model_name: "model-b", aliases: [], display_name: "B" }),
      ],
    });
    expect(Object.keys(converted.models).sort()).toEqual(["a1", "model-a", "model-b"]);
    expect(converted.models["model-a"].aliases).toEqual(["model-b", "a1"]);
    expect(converted.models["model-b"].display_name).toBe("B");
  });

  it("skips a model whose conversion throws instead of aborting the table", () => {
    const broken = claudeEntry({ model_name: "broken", aliases: [] });
    Object.defineProperty(broken, "pricing", {
      get() {
        throw new Error("boom");
      },
    });
    const converted = convertCptTable({
      schema: "cchp.pricing-table/v1",
      version: "v1",
      currency: "USD",
      refreshed_at: "2026-07-01T00:00:00.000Z",
      providers: PROVIDERS,
      models: [broken, claudeEntry({ model_name: "fine", aliases: [] })],
    });
    expect(Object.keys(converted.models)).toEqual(["fine"]);
    expect(converted.failures).toEqual({ broken: "conversion_error" });
  });

  it("excludes models with parse issues and reports them with their aliases", () => {
    const converted = convertCptTable({
      schema: "cchp.pricing-table/v1",
      version: "v1",
      currency: "USD",
      refreshed_at: "2026-07-01T00:00:00.000Z",
      providers: PROVIDERS,
      issues: { "model-b": "malformed_track" },
      models: [
        // model-a 的别名与失败模型同名,不能覆盖失败模型的原记录
        claudeEntry({ model_name: "model-a", aliases: ["model-b", "a1"] }),
        claudeEntry({ model_name: "model-b", aliases: [" b1 ", "model-a"] }),
      ],
    });
    expect(Object.keys(converted.models).sort()).toEqual(["a1", "model-a"]);
    expect(converted.failures).toEqual({ "model-b": "malformed_track", b1: "malformed_track" });
  });
});

describe("malformed supported pricing values", () => {
  const table = (models: CptModelEntry[], issueAliases?: Record<string, string[]>) => ({
    schema: "cchp.pricing-table/v1" as const,
    version: "v1",
    currency: "USD",
    refreshed_at: "2026-07-01T00:00:00.000Z",
    providers: PROVIDERS,
    models,
    ...(issueAliases ? { issues: { gone: "malformed_model" as const }, issueAliases } : {}),
  });
  const withVariant = (name: string, variant: Partial<CptPricingVariant>, aliases?: string[]) =>
    claudeEntry({
      model_name: name,
      aliases: aliases ?? [],
      pricing: [claudeVariant(variant)],
    });

  it("fails the whole model when one supported charge price is malformed", () => {
    const converted = convertCptTable(
      table([
        claudeEntry({ model_name: "fine", aliases: [] }),
        withVariant(
          "half",
          {
            charges: {
              prompt: { unit: "per_M_tokens", price: "1" },
              completion: { unit: "per_M_tokens", price: "bad" },
            },
          },
          ["half-alias"]
        ),
      ])
    );
    expect(Object.keys(converted.models)).toEqual(["fine"]);
    expect(converted.failures).toEqual({
      half: "malformed_value",
      "half-alias": "malformed_value",
    });
  });

  it.each([
    ["hex price", { charges: { prompt: { unit: "per_M_tokens", price: "0x10" } } }],
    ["negative price", { charges: { prompt: { unit: "per_M_tokens", price: "-1" } } }],
    [
      "unparseable default factor",
      {
        charges: { prompt: { unit: "per_M_tokens", price: "1" } },
        tracks: [{ label: "std", factor: "one", triggers: [] }],
      },
    ],
    [
      "malformed charge factor",
      {
        charges: { prompt: { unit: "per_M_tokens", price: "1" } },
        tracks: [
          {
            label: ">200K",
            factor: "2",
            charge_factors: { prompt: "x" },
            triggers: [{ kind: "input_tokens_above", threshold: 200000 }],
          },
        ],
      },
    ],
    [
      "string inclusive",
      {
        charges: { prompt: { unit: "per_M_tokens", price: "1" } },
        tracks: [
          {
            label: ">200K",
            factor: "2",
            triggers: [{ kind: "input_tokens_above", threshold: 200000, inclusive: "false" }],
          },
        ],
      },
    ],
    [
      "string threshold",
      {
        charges: { prompt: { unit: "per_M_tokens", price: "1" } },
        tracks: [
          {
            label: ">200K",
            factor: "2",
            triggers: [{ kind: "input_tokens_above", threshold: "1" }],
          },
        ],
      },
    ],
  ])("treats a %s as a model-level failure", (_label, variant) => {
    const entry = withVariant("m", variant as Partial<CptPricingVariant>);
    expect(findMalformedPricingValue(entry, "USD")).toBe(true);
    expect(convertCptTable(table([entry])).failures).toEqual({ m: "malformed_value" });
  });

  it("keeps the intentional skip for non-USD and unsupported charges", () => {
    const cnyOnly = withVariant("cny", {
      charges: { prompt: { unit: "per_M_tokens", price: "bad", currency: "CNY" } },
    });
    const unsupported = withVariant("extra", {
      charges: {
        prompt: { unit: "per_M_tokens", price: "1" },
        audio_seconds: { unit: "per_second", price: "bad" },
      },
      tracks: [
        { label: "std", factor: "1", triggers: [] },
        // 不支持的轨道不会被应用,factor 无效也不算畸形
        {
          label: "eu",
          factor: "?",
          triggers: [{ kind: "header_matches", header: "x", pattern: "y" }],
        },
      ],
    });
    expect(findMalformedPricingValue(cnyOnly, "USD")).toBe(false);
    expect(findMalformedPricingValue(unsupported, "USD")).toBe(false);
    const converted = convertCptTable(table([cnyOnly, unsupported]));
    expect(Object.keys(converted.models)).toEqual(["extra"]);
    expect(converted.failures).toEqual({});
  });

  it("reports a model with supported charges that converts to nothing", () => {
    const entry = withVariant("proto", {
      provider: "__proto__",
      charges: { prompt: { unit: "per_M_tokens", price: "1" } },
    });
    expect(convertCptTable(table([entry])).failures).toEqual({ proto: "malformed_value" });
  });

  it("treats only boolean true inclusive as >=", () => {
    const track = (inclusive: unknown) =>
      ({
        label: "t",
        factor: "2",
        triggers: [{ kind: "input_tokens_above", threshold: 64000, inclusive }],
      }) as unknown as CptTrack;
    expect(classifyTrack(track(false))).toEqual({
      kind: "custom_tier",
      thresholdTokens: 64000,
      priority: false,
    });
    expect(classifyTrack(track("true"))).toMatchObject({ thresholdTokens: 64000 });
    expect(classifyTrack(track(true))).toMatchObject({ thresholdTokens: 63999 });
  });

  it("keeps aliases of structurally malformed entries and blocks other aliases from taking them", () => {
    const converted = convertCptTable(
      table([claudeEntry({ model_name: "other", aliases: ["gone-alias", "o1"] })], {
        gone: ["gone-alias"],
      })
    );
    expect(Object.keys(converted.models).sort()).toEqual(["o1", "other"]);
    expect(converted.failures).toEqual({
      gone: "malformed_model",
      "gone-alias": "malformed_model",
    });
  });
});
