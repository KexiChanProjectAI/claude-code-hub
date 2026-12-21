"use client";

import { XCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { InlineWarning } from "@/components/ui/inline-warning";
import { analyzeKeyGroupScope, normalizeProviderGroup } from "@/lib/utils/provider-group";

interface KeyGroupScopeNoticeProps {
  /** The user's granted provider groups; nothing is shown when unknown. */
  userProviderGroup?: string | null;
  keyProviderGroup?: string | null;
}

/**
 * Routing intersects a key's groups with the user's grant. Warn when some key groups are not
 * granted (amber), or when none are, which usually leaves the key with no provider (red).
 */
export function KeyGroupScopeNotice({
  userProviderGroup,
  keyProviderGroup,
}: KeyGroupScopeNoticeProps) {
  const t = useTranslations("dashboard.userManagement.keyEditSection.fields.providerGroup");
  if (!userProviderGroup) return null;

  const { outOfScope, noOverlap } = analyzeKeyGroupScope(userProviderGroup, keyProviderGroup);
  if (noOverlap) {
    const granted = normalizeProviderGroup(userProviderGroup).split(",").join(", ");
    return (
      <div className="flex items-start gap-1.5 text-xs text-destructive" role="alert">
        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0">{t("noOverlap", { groups: granted })}</span>
      </div>
    );
  }
  if (outOfScope.length > 0) {
    return <InlineWarning>{t("outOfScope", { groups: outOfScope.join(", ") })}</InlineWarning>;
  }
  return null;
}
