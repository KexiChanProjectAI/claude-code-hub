import { PROVIDER_GROUP } from "@/lib/constants/provider.constants";

const PROVIDER_GROUP_SEPARATOR = /[,，\n\r]+/;

function splitProviderGroupValue(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }

  return value
    .split(PROVIDER_GROUP_SEPARATOR)
    .map((group) => group.trim())
    .filter(Boolean);
}

/**
 * Normalize provider group value to a consistent format
 * - Returns "default" for null/undefined/empty values
 * - Trims whitespace and removes duplicates
 * - Sorts groups alphabetically for consistency
 */
export function normalizeProviderGroup(value: unknown): string {
  const groups = splitProviderGroupValue(value);
  if (groups.length === 0) return PROVIDER_GROUP.DEFAULT;

  return Array.from(new Set(groups)).sort().join(",");
}

/**
 * Normalize provider group tag string for provider.groupTag storage.
 * - Supports English comma, Chinese comma and line breaks as separators
 * - Trims whitespace and removes duplicates while preserving input order
 * - Returns null for null/undefined/empty values
 */
export function normalizeProviderGroupTag(value: unknown): string | null {
  const groups = splitProviderGroupValue(value);
  if (groups.length === 0) return null;

  return Array.from(new Set(groups)).join(",");
}

/**
 * Parse a provider group / groupTag string into an array.
 * Supports English comma, Chinese comma and line breaks as separators.
 */
export function parseProviderGroups(value: unknown): string[] {
  return splitProviderGroupValue(value);
}

/**
 * 仅在明确需要“未分组 provider 也属于 default 组”语义的调用点使用。
 * 原始解析语义保持不变：空输入仍然由 parseProviderGroups 返回 []。
 */
export function resolveProviderGroupsWithDefault(value: unknown): string[] {
  const groups = parseProviderGroups(value);
  if (groups.length === 0) {
    return [PROVIDER_GROUP.DEFAULT];
  }

  return groups;
}

/**
 * Resolve the provider groups that should participate in billing.
 *
 * Explicit user/key groups are intersected with the selected provider's tags,
 * preserving the user/key declaration order. A wildcard grants access to all
 * providers but only falls back to the provider's own tag order when there is
 * no explicit matching group.
 */
export function resolveBillingProviderGroups(
  providerGroupTag: unknown,
  userGroupsValue: unknown
): string[] {
  const providerGroups = resolveProviderGroupsWithDefault(providerGroupTag);
  const userGroups = parseProviderGroups(userGroupsValue);
  const providerGroupSet = new Set(providerGroups);

  const explicitMatches = userGroups.filter(
    (group) => group !== PROVIDER_GROUP.ALL && providerGroupSet.has(group)
  );
  if (explicitMatches.length > 0) {
    return explicitMatches;
  }

  if (userGroups.includes(PROVIDER_GROUP.ALL)) {
    return providerGroups;
  }

  return [];
}

/**
 * Whether a provider's groupTag matches any of the given groups (comma separated).
 * `*` matches every provider; an untagged provider belongs only to `default`.
 */
export function matchesProviderGroups(providerGroupTag: unknown, groupsValue: unknown): boolean {
  const groups = parseProviderGroups(groupsValue);
  if (groups.includes(PROVIDER_GROUP.ALL)) {
    return true;
  }

  const providerTags = resolveProviderGroupsWithDefault(providerGroupTag);
  return providerTags.some((tag) => groups.includes(tag));
}

/**
 * The provider groups a request may be routed to.
 *
 * `userGroup` is what an admin granted the user; `keyGroup` narrows it for one key. A provider
 * is usable only when it matches both (the intersection of the two provider sets). Either side
 * left empty falls back to `default`.
 */
export interface ProviderGroupScope {
  userGroup: string;
  keyGroup: string;
}

interface ProviderGroupScopeAuth {
  user?: { providerGroup?: string | null } | null;
  key?: { providerGroup?: string | null } | null;
}

export function resolveProviderGroupScope(auth: ProviderGroupScopeAuth): ProviderGroupScope {
  return {
    userGroup: normalizeProviderGroup(auth.user?.providerGroup),
    keyGroup: normalizeProviderGroup(auth.key?.providerGroup),
  };
}

export function matchesProviderGroupScope(
  providerGroupTag: unknown,
  scope: ProviderGroupScope
): boolean {
  return (
    matchesProviderGroups(providerGroupTag, scope.userGroup) &&
    matchesProviderGroups(providerGroupTag, scope.keyGroup)
  );
}

/** Stable cache-key fragment for a scope (listings and catalogs are cached per scope). */
export function providerGroupScopeCacheKey(scope: ProviderGroupScope): string {
  return `${scope.userGroup}&${scope.keyGroup}`;
}

/**
 * How a key's groups sit inside the user's grant, for admin-facing warnings.
 * - `outOfScope`: key groups the user is not granted (each side's `*` excluded)
 * - `noOverlap`: no key group is granted, so the key reaches only providers that happen to be
 *   tagged with both a granted group and one of the key's groups (usually none)
 */
export function analyzeKeyGroupScope(
  userGroupValue: unknown,
  keyGroupValue: unknown
): { outOfScope: string[]; noOverlap: boolean } {
  const userGroups = parseProviderGroups(normalizeProviderGroup(userGroupValue));
  const keyGroups = parseProviderGroups(normalizeProviderGroup(keyGroupValue));
  if (userGroups.includes(PROVIDER_GROUP.ALL) || keyGroups.includes(PROVIDER_GROUP.ALL)) {
    return { outOfScope: [], noOverlap: false };
  }

  const granted = new Set(userGroups);
  const outOfScope = keyGroups.filter((group) => !granted.has(group));
  return { outOfScope, noOverlap: outOfScope.length === keyGroups.length };
}

/**
 * Group used for per-group priority overrides and billing multipliers: the key's groups, or
 * the user's grant when the key follows it with `*`.
 */
export function resolvePricingProviderGroup(
  userGroupValue: string | null | undefined,
  keyGroupValue: string | null | undefined
): string {
  const keyGroup = keyGroupValue || PROVIDER_GROUP.DEFAULT;
  if (parseProviderGroups(keyGroup).includes(PROVIDER_GROUP.ALL)) {
    return userGroupValue || PROVIDER_GROUP.DEFAULT;
  }
  return keyGroup;
}

/**
 * Normalize a tag-input group selection: picking `*` last collapses to `*`; picking a concrete
 * group drops the `*` / `default` placeholders.
 */
export function normalizeGroupSelection(value: string): string {
  const groups = parseProviderGroups(value);
  if (groups.length <= 1) return groups.join(",");
  if (groups[groups.length - 1] === PROVIDER_GROUP.ALL) return PROVIDER_GROUP.ALL;
  return groups
    .filter((group) => group !== PROVIDER_GROUP.ALL && group !== PROVIDER_GROUP.DEFAULT)
    .join(",");
}
