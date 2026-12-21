import { describe, expect, test } from "vitest";
import {
  analyzeKeyGroupScope,
  matchesProviderGroupScope,
  matchesProviderGroups,
  normalizeGroupSelection,
  normalizeProviderGroup,
  normalizeProviderGroupTag,
  parseProviderGroups,
  providerGroupScopeCacheKey,
  resolveBillingProviderGroups,
  resolvePricingProviderGroup,
  resolveProviderGroupScope,
  resolveProviderGroupsWithDefault,
} from "./provider-group";

describe("provider-group utils", () => {
  test("parseProviderGroups 应支持中文逗号和换行作为分隔符", () => {
    expect(parseProviderGroups("研发，渠道\n直营")).toEqual(["研发", "渠道", "直营"]);
  });

  test("normalizeProviderGroup 应在支持中文标签的同时做去重和排序", () => {
    expect(normalizeProviderGroup("研发，渠道\n研发")).toBe("渠道,研发");
  });

  test("normalizeProviderGroupTag 应支持中文标签并保留原始顺序", () => {
    expect(normalizeProviderGroupTag("直营，华北\n直营")).toBe("直营,华北");
  });

  test("normalizeProviderGroupTag 在空输入时应返回 null", () => {
    expect(normalizeProviderGroupTag("  ， \n  ")).toBeNull();
  });

  test("returns default membership for null or blank group tags", () => {
    expect(resolveProviderGroupsWithDefault(null)).toEqual(["default"]);
    expect(resolveProviderGroupsWithDefault("   ")).toEqual(["default"]);
    expect(resolveProviderGroupsWithDefault("openai,default")).toEqual(["openai", "default"]);
  });

  test("keeps raw parse semantics unchanged for empty input", () => {
    expect(parseProviderGroups(null)).toEqual([]);
    expect(parseProviderGroups("   ")).toEqual([]);
  });

  test("计费分组应取用户分组与已选供应商标签的交集", () => {
    expect(
      resolveBillingProviderGroups("cus_gpt,gpt_test", "cus_claude_pro,cus_grok,gpt_test,mimo")
    ).toEqual(["gpt_test"]);
  });

  test("计费分组应保留用户分组声明顺序", () => {
    expect(resolveBillingProviderGroups("group-b,group-a", "group-a,group-b")).toEqual([
      "group-a",
      "group-b",
    ]);
  });

  test("通配分组应按供应商标签解析倍率", () => {
    expect(resolveBillingProviderGroups("group-b,group-a", "*")).toEqual(["group-b", "group-a"]);
  });

  test("显式匹配分组应优先于通配分组", () => {
    expect(resolveBillingProviderGroups("group-b,group-a", "*,group-a")).toEqual(["group-a"]);
  });

  test("未分组供应商在通配访问下应使用 default 计费分组", () => {
    expect(resolveBillingProviderGroups(null, "*")).toEqual(["default"]);
  });

  test("无交集且无通配权限时不应选择无关分组倍率", () => {
    expect(resolveBillingProviderGroups("group-b", "group-a")).toEqual([]);
  });

  describe("user grant x key group scope", () => {
    test("matchesProviderGroups: any listed group matches; * matches all; untagged is default", () => {
      expect(matchesProviderGroups("vendorA", "vendorA,vendorB")).toBe(true);
      expect(matchesProviderGroups("vendorC", "vendorA,vendorB")).toBe(false);
      expect(matchesProviderGroups("vendorC", "*")).toBe(true);
      expect(matchesProviderGroups(null, "default")).toBe(true);
      expect(matchesProviderGroups(null, "vendorA")).toBe(false);
    });

    test("resolveProviderGroupScope normalizes both sides and defaults empty values", () => {
      expect(
        resolveProviderGroupScope({
          user: { providerGroup: "vendorB，vendorA" },
          key: { providerGroup: null },
        })
      ).toEqual({ userGroup: "vendorA,vendorB", keyGroup: "default" });
      expect(resolveProviderGroupScope({ user: null, key: null })).toEqual({
        userGroup: "default",
        keyGroup: "default",
      });
    });

    test("a provider must match both the user grant and the key groups", () => {
      const scope = resolveProviderGroupScope({
        user: { providerGroup: "vendorA,vendorB" },
        key: { providerGroup: "vendorB,vendorC" },
      });
      expect(matchesProviderGroupScope("vendorA", scope)).toBe(false);
      expect(matchesProviderGroupScope("vendorB", scope)).toBe(true);
      expect(matchesProviderGroupScope("vendorC", scope)).toBe(false);
      expect(matchesProviderGroupScope("vendorB,vendorC", scope)).toBe(true);
      // Each side may match a different tag of a multi-tag provider.
      expect(matchesProviderGroupScope("vendorA,vendorC", scope)).toBe(true);
    });

    test("* on either side defers to the other side", () => {
      const keyFollowsGrant = resolveProviderGroupScope({
        user: { providerGroup: "vendorA" },
        key: { providerGroup: "*" },
      });
      expect(matchesProviderGroupScope("vendorA", keyFollowsGrant)).toBe(true);
      expect(matchesProviderGroupScope("vendorB", keyFollowsGrant)).toBe(false);

      const unrestrictedUser = resolveProviderGroupScope({
        user: { providerGroup: "*" },
        key: { providerGroup: "vendorB" },
      });
      expect(matchesProviderGroupScope("vendorB", unrestrictedUser)).toBe(true);
      expect(matchesProviderGroupScope("vendorA", unrestrictedUser)).toBe(false);
    });

    test("providerGroupScopeCacheKey distinguishes user and key sides", () => {
      expect(providerGroupScopeCacheKey({ userGroup: "a", keyGroup: "b" })).toBe("a&b");
      expect(providerGroupScopeCacheKey({ userGroup: "b", keyGroup: "a" })).toBe("b&a");
    });
  });

  describe("admin-facing helpers", () => {
    test("analyzeKeyGroupScope reports ungranted key groups and empty overlap", () => {
      expect(analyzeKeyGroupScope("vendorA,vendorB", "vendorB")).toEqual({
        outOfScope: [],
        noOverlap: false,
      });
      expect(analyzeKeyGroupScope("vendorA,vendorB", "vendorB,vendorC")).toEqual({
        outOfScope: ["vendorC"],
        noOverlap: false,
      });
      expect(analyzeKeyGroupScope("vendorA", "vendorC")).toEqual({
        outOfScope: ["vendorC"],
        noOverlap: true,
      });
      // A key left on default for a vendor-only user is the common dead-key case.
      expect(analyzeKeyGroupScope("vendorA", null)).toEqual({
        outOfScope: ["default"],
        noOverlap: true,
      });
      expect(analyzeKeyGroupScope("vendorA", "*")).toEqual({ outOfScope: [], noOverlap: false });
      expect(analyzeKeyGroupScope("*", "vendorZ")).toEqual({ outOfScope: [], noOverlap: false });
    });

    test("resolvePricingProviderGroup uses the user grant only when the key follows it", () => {
      expect(resolvePricingProviderGroup("vendorA,vendorB", "vendorB")).toBe("vendorB");
      expect(resolvePricingProviderGroup("vendorA,vendorB", "*")).toBe("vendorA,vendorB");
      expect(resolvePricingProviderGroup(null, "*")).toBe("default");
      expect(resolvePricingProviderGroup("vendorA", null)).toBe("default");
    });

    test("normalizeGroupSelection: a concrete pick drops placeholders, a final * wins", () => {
      expect(normalizeGroupSelection("*,vendorA")).toBe("vendorA");
      expect(normalizeGroupSelection("default,vendorA")).toBe("vendorA");
      expect(normalizeGroupSelection("vendorA,vendorB,*")).toBe("*");
      expect(normalizeGroupSelection("vendorA")).toBe("vendorA");
      expect(normalizeGroupSelection("")).toBe("");
    });
  });
});
