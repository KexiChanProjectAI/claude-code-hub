import { describe, expect, it } from "vitest";
import { buildCodexCatalogEntry } from "@/lib/codex-catalog/build";
import { loadBuiltinTemplates } from "@/lib/codex-catalog/templates";

function efforts(entry: { supported_reasoning_levels: { effort: string }[] } | null): string[] {
  return entry?.supported_reasoning_levels.map((level) => level.effort) ?? [];
}

describe("Codex catalog: persistent and ultra reasoning levels", () => {
  it("serves gpt-6.3-astra from its own template with the persistent level", () => {
    const entry = buildCodexCatalogEntry("gpt-6.3-astra", loadBuiltinTemplates(), []);

    expect(entry?.display_name).not.toBe("gpt-6.3-astra");
    expect(efforts(entry)).toEqual(expect.arrayContaining(["max", "ultra", "persistent"]));
    const messages = entry?.model_messages as Record<string, unknown> | null | undefined;
    expect(typeof messages?.persistent_instructions).toBe("string");
    expect(messages?.persistent_turn_budget).toMatchObject({ budget_seconds: expect.any(Number) });
  });

  it("keeps the persistent level for a provider-prefixed gateway id", () => {
    const entry = buildCodexCatalogEntry("openai/test/gpt-6.3-astra", loadBuiltinTemplates(), [
      "openai/test/",
    ]);

    expect(entry?.slug).toBe("openai/test/gpt-6.3-astra");
    expect(efforts(entry)).toContain("persistent");
  });

  it("does not offer persistent on models whose template lacks it", () => {
    const entry = buildCodexCatalogEntry("gpt-6.2-astra", loadBuiltinTemplates(), []);

    expect(efforts(entry)).toContain("ultra");
    expect(efforts(entry)).not.toContain("persistent");
  });

  it("drops persistent when a model only borrows a family or fallback template", () => {
    const templates = loadBuiltinTemplates();
    const family = buildCodexCatalogEntry("gpt-6.9-nova", templates, []);
    const fallback = buildCodexCatalogEntry("some-unknown-model", templates, []);

    for (const entry of [family, fallback]) {
      expect(entry).not.toBeNull();
      expect(efforts(entry)).toContain("ultra");
      expect(efforts(entry)).not.toContain("persistent");
      expect(entry?.default_reasoning_level).not.toBe("persistent");
    }
  });

  it("clears a persistent default on a borrowed template", () => {
    const [astra] = loadBuiltinTemplates().filter((t) => t.slug === "gpt-6.3-astra");
    const template = { ...astra, default_reasoning_level: "persistent" };
    const entry = buildCodexCatalogEntry("gpt-6.9-nova", [template], []);

    expect(entry?.default_reasoning_level).toBeNull();
    expect(efforts(entry)).not.toContain("persistent");
  });
});
