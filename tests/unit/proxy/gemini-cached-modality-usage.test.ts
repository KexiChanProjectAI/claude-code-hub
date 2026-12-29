import { describe, expect, test } from "vitest";
import {
  extractUsageMetrics,
  parseUsageFromResponseText,
} from "@/app/v1/_lib/proxy/response-handler";

const text = (tokenCount: number) => ({ modality: "TEXT", tokenCount });
const image = (tokenCount: number) => ({ modality: "IMAGE", tokenCount });

describe("Gemini cached tokens with modality details", () => {
  test("subtracts cached text from promptTokensDetails", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 30000,
      cachedContentTokenCount: 5000,
      candidatesTokenCount: 10,
      promptTokensDetails: [text(30000)],
    });
    expect(usage?.input_tokens).toBe(25000);
    expect(usage?.cache_read_input_tokens).toBe(5000);
  });

  test("uses cacheTokensDetails to split cached text and images", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 200,
      cachedContentTokenCount: 100,
      promptTokensDetails: [text(100), image(100)],
      cacheTokensDetails: [image(100)],
    });
    expect(usage?.input_tokens).toBe(100);
    expect(usage?.input_image_tokens).toBeUndefined();
    expect(usage?.cache_read_input_tokens).toBe(100);
  });

  test("allocates cached tokens missing from partial cache details", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 200,
      cachedContentTokenCount: 100,
      promptTokensDetails: [text(100), image(100)],
      cacheTokensDetails: [text(60)],
    });
    // 未缓存输入 + 缓存读 = promptTokenCount
    expect((usage?.input_tokens ?? 0) + (usage?.input_image_tokens ?? 0)).toBe(100);
    expect(usage?.cache_read_input_tokens).toBe(100);
  });

  test("ignores empty cache details and falls back to apportioning", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 100,
      cachedContentTokenCount: 40,
      promptTokensDetails: [text(100)],
      cacheTokensDetails: [text(0)],
    });
    expect(usage?.input_tokens).toBe(60);
  });

  test("does not subtract cache details when nothing was cached", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 100,
      promptTokensDetails: [text(100)],
      cacheTokensDetails: [text(50)],
    });
    expect(usage?.input_tokens).toBe(100);
  });

  test("bills prompt tokens missing from incomplete prompt details as text", () => {
    const usage = extractUsageMetrics({
      promptTokenCount: 150,
      promptTokensDetails: [image(100)],
    });
    expect(usage?.input_tokens).toBe(50);
    expect(usage?.input_image_tokens).toBe(100);
  });
});

describe("Gemini JSON array responses", () => {
  test("takes the last cumulative usageMetadata, including wrapped responses", () => {
    const body = JSON.stringify([
      { candidates: [], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } },
      { response: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 7 } } },
      { candidates: [] },
    ]);
    const { usageMetrics } = parseUsageFromResponseText(body, "gemini");
    expect(usageMetrics?.input_tokens).toBe(10);
    expect(usageMetrics?.output_tokens).toBe(7);
  });
});
