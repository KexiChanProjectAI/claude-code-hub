import { describe, expect, it } from "vitest";
import { canonicalizeApiKey } from "@/lib/api/auth-header-extractor";

describe("canonicalizeApiKey", () => {
  it("maps every _ to -", () => {
    expect(canonicalizeApiKey("sk_ab_cd")).toBe("sk-ab-cd");
  });

  it("leaves keys without _ unchanged", () => {
    expect(canonicalizeApiKey("sk-0123abcd")).toBe("sk-0123abcd");
    expect(canonicalizeApiKey("SK-AbC")).toBe("SK-AbC");
  });
});
