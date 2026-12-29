"use client";

import { Info } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  formatTokenCount,
  getTierRawMultiplier,
  TIER_IMAGE_FIELDS,
  TIER_PRICE_FIELDS,
  TIER_PRIORITY_FIELDS,
  type TierPriceField,
  tierRowsFromPriceData,
  WINDOW_MULTIPLIER_FIELDS,
  type WindowMultiplierField,
  windowRowsFromPriceData,
} from "@/lib/utils/dynamic-pricing-form";
import {
  collectModelPriceFieldEntries,
  hasDynamicPricingFields,
  type ModelPriceFieldEntry,
} from "@/lib/utils/model-price-fields";
import type { ModelPrice, ModelPriceData } from "@/types/model-price";

interface ModelPriceDetailsDialogProps {
  price: ModelPrice;
  trigger?: React.ReactNode;
}

const FIELD_LABEL_KEYS: Record<string, string> = {
  mode: "mode",
  display_name: "displayName",
  litellm_provider: "litellmProvider",
  vendor: "vendor",
  slug: "slug",
  official_pricing_provider: "officialPricingProvider",
  model_family: "modelFamily",
  knowledge_cutoff: "knowledgeCutoff",
  selected_pricing_provider: "selectedPricingProvider",
  selected_pricing_source_model: "selectedPricingSourceModel",
  selected_pricing_resolution: "selectedPricingResolution",
  max_input_tokens: "maxInputTokens",
  max_output_tokens: "maxOutputTokens",
  max_tokens: "maxTokens",
  output_vector_size: "outputVectorSize",
  input_cost_per_token: "inputCostPerToken",
  output_cost_per_token: "outputCostPerToken",
  input_cost_per_request: "inputCostPerRequest",
  output_cost_per_image: "outputCostPerImage",
  input_cost_per_second: "inputCostPerSecond",
  file_search_cost_per_1k_calls: "fileSearchCostPer1kCalls",
};

function formatValue(
  value: unknown,
  t: ReturnType<typeof useTranslations<"settings.prices">>
): string {
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? value.toLocaleString("en-US", { maximumFractionDigits: 10 })
      : "-";
  }
  if (typeof value === "boolean") {
    return value ? t("details.booleanTrue") : t("details.booleanFalse");
  }
  if (typeof value === "string") {
    return value;
  }
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "-";
  }
  return JSON.stringify(value);
}

function resolveEntryLabel(
  entry: ModelPriceFieldEntry,
  t: ReturnType<typeof useTranslations<"settings.prices">>
): string {
  const fieldLabelKey = FIELD_LABEL_KEYS[entry.key];
  if (fieldLabelKey) {
    return t(`details.fields.${fieldLabelKey}`);
  }

  return entry.label;
}

function kindLabel(
  kind: ModelPriceFieldEntry["kind"],
  t: ReturnType<typeof useTranslations<"settings.prices">>
): string {
  switch (kind) {
    case "supported":
      return t("details.kindSupported");
    case "unsupported":
      return t("details.kindUnsupported");
    default:
      return t("details.kindDisplay");
  }
}

type DynamicTranslator = ReturnType<typeof useTranslations<"settings.prices.dynamicPricing">>;

const TIER_PRICE_LABEL_KEY: Record<TierPriceField, string> = {
  input: "tiers.priceInput",
  output: "tiers.priceOutput",
  cacheRead: "tiers.priceCacheRead",
  cacheWrite5m: "tiers.priceCacheWrite5m",
  cacheWrite1h: "tiers.priceCacheWrite1h",
};

const WINDOW_MULTIPLIER_LABEL_KEY: Record<WindowMultiplierField, string> = {
  input: "windows.multiplierInput",
  output: "windows.multiplierOutput",
  cacheCreation: "windows.multiplierCacheCreation",
  cacheRead: "windows.multiplierCacheRead",
};

function formatDays(days: number[], t: DynamicTranslator): string {
  const sorted = [...new Set(days)]
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    .sort((a, b) => a - b);
  if (sorted.length === 7) return t("windows.presetAll");
  if (sorted.join() === "1,2,3,4,5") return t("windows.presetWeekdays");
  if (sorted.join() === "6,7") return t("windows.presetWeekends");
  return sorted.map((day) => t(`windows.dayShort.${day}`)).join(" ");
}

function DynamicPricingSummary({ priceData }: { priceData: ModelPriceData }) {
  const t = useTranslations("settings.prices.dynamicPricing");
  const tiers = useMemo(() => tierRowsFromPriceData(priceData), [priceData]);
  const windows = useMemo(() => windowRowsFromPriceData(priceData), [priceData]);

  if (tiers.length === 0 && windows.length === 0) {
    return null;
  }

  return (
    <section className="space-y-3">
      <div className="text-sm font-medium">{t("details.title")}</div>
      {tiers.map((tier) => {
        const parts = TIER_PRICE_FIELDS.flatMap((field) => {
          const label = t(TIER_PRICE_LABEL_KEY[field]);
          // 显式单价与倍率可以同时存在：倍率仍决定 priority、图片 token 与派生缓存价，两者都显示
          const multiplier = getTierRawMultiplier(tier, field);
          return [
            ...(tier.prices[field] ? [`${label} $${tier.prices[field]}/M`] : []),
            ...(multiplier !== null ? [`${label} x${multiplier}`] : []),
          ];
        });
        const imageParts = TIER_IMAGE_FIELDS.flatMap((field) =>
          tier.imagePrices[field]
            ? [
                `${t(field === "input" ? "tiers.imageInput" : "tiers.imageOutput")} $${tier.imagePrices[field]}/M`,
              ]
            : []
        );
        const priorityParts = TIER_PRIORITY_FIELDS.flatMap((field) =>
          tier.priorityPrices[field]
            ? [
                `${t("tiers.priorityLabel", { label: t(TIER_PRICE_LABEL_KEY[field]) })} $${tier.priorityPrices[field]}/M`,
              ]
            : []
        );
        return (
          <div key={tier.id} className="rounded-md border border-white/10 bg-white/[0.02] p-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              {t("tiers.thresholdHint", {
                value: formatTokenCount(tier.thresholdTokens) ?? tier.thresholdTokens,
              })}
              <Badge variant="outline">
                {tier.scope === "session" ? t("tiers.scopeSession") : t("tiers.scopeRequest")}
              </Badge>
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{parts.join(" / ")}</div>
            {imageParts.length > 0 ? (
              <div className="mt-1 text-xs text-muted-foreground">{imageParts.join(" / ")}</div>
            ) : null}
            {priorityParts.length > 0 ? (
              <div className="mt-1 text-xs text-muted-foreground">{priorityParts.join(" / ")}</div>
            ) : null}
          </div>
        );
      })}
      {windows.map((window, index) => {
        const overrides = WINDOW_MULTIPLIER_FIELDS.flatMap((field) =>
          window.multipliers[field]
            ? [`${t(WINDOW_MULTIPLIER_LABEL_KEY[field])} x${window.multipliers[field]}`]
            : []
        );
        return (
          <div key={window.id} className="rounded-md border border-white/10 bg-white/[0.02] p-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Badge variant="outline">{t("windows.order", { index: index + 1 })}</Badge>
              {window.label || t("windows.title")}
            </div>
            <div className="mt-1 font-mono text-xs text-muted-foreground">
              {window.start}-{window.end} {window.timezone} / {formatDays(window.days, t)}
              {window.multiplier ? ` / x${window.multiplier}` : ""}
            </div>
            {overrides.length > 0 ? (
              <div className="mt-1 text-xs text-muted-foreground">{overrides.join(" / ")}</div>
            ) : null}
            {window.effectiveFrom || window.effectiveUntil ? (
              <div className="mt-1 font-mono text-xs text-muted-foreground">
                {t("details.effectiveRange", {
                  from: window.effectiveFrom || t("details.effectiveOpen"),
                  until: window.effectiveUntil || t("details.effectiveOpen"),
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function ProviderDynamicPricing({ node, notApplied }: { node: unknown; notApplied: boolean }) {
  const t = useTranslations("settings.prices.dynamicPricing");
  if (!hasDynamicPricingFields(node)) return null;
  return (
    <div className="mt-3 space-y-2">
      {notApplied ? (
        <p
          data-testid="provider-dynamic-pricing-not-applied"
          className="text-xs text-amber-600 dark:text-amber-400"
        >
          {t("details.providerRulesNotApplied")}
        </p>
      ) : null}
      <DynamicPricingSummary priceData={node as ModelPriceData} />
    </div>
  );
}

function FieldRow({
  entry,
  t,
}: {
  entry: ModelPriceFieldEntry;
  t: ReturnType<typeof useTranslations<"settings.prices">>;
}) {
  return (
    <div className="rounded-md border border-white/10 bg-white/[0.02] p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{resolveEntryLabel(entry, t)}</div>
          <div className="mt-1 font-mono text-[11px] text-muted-foreground">{entry.path}</div>
        </div>
        <Badge variant="outline" className="shrink-0">
          {kindLabel(entry.kind, t)}
        </Badge>
      </div>
      <div className="mt-2 break-all font-mono text-xs text-foreground">
        {formatValue(entry.value, t)}
      </div>
    </div>
  );
}

export function ModelPriceDetailsDialog({ price, trigger }: ModelPriceDetailsDialogProps) {
  const t = useTranslations("settings.prices");

  const { coreEntries, additionalBillableEntries, additionalMetadataEntries, providerGroups } =
    useMemo(() => {
      const entries = collectModelPriceFieldEntries(price.priceData);
      const groups = new Map<string, ModelPriceFieldEntry[]>();
      const core: ModelPriceFieldEntry[] = [];
      const extraBillable: ModelPriceFieldEntry[] = [];
      const extraMetadata: ModelPriceFieldEntry[] = [];

      // 只有阶梯 / 分时字段的供应商节点也要展示
      const pricingNodes = price.priceData.pricing;
      if (pricingNodes && typeof pricingNodes === "object" && !Array.isArray(pricingNodes)) {
        for (const [providerKey, node] of Object.entries(pricingNodes)) {
          if (hasDynamicPricingFields(node)) groups.set(providerKey, []);
        }
      }

      for (const entry of entries) {
        if (entry.source === "provider_pricing") {
          const key = entry.providerKey ?? "unknown";
          const bucket = groups.get(key) ?? [];
          bucket.push(entry);
          groups.set(key, bucket);
          continue;
        }

        if (entry.isCore) {
          core.push(entry);
          continue;
        }

        if (entry.kind === "display") {
          extraMetadata.push(entry);
        } else {
          extraBillable.push(entry);
        }
      }

      return {
        coreEntries: core,
        additionalBillableEntries: extraBillable,
        additionalMetadataEntries: extraMetadata,
        providerGroups: Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0])),
      };
    }, [price.priceData]);

  const defaultTrigger = (
    <Button variant="ghost" size="sm">
      <Info className="mr-2 h-4 w-4" />
      {t("actions.viewDetails")}
    </Button>
  );

  return (
    <Dialog>
      <DialogTrigger asChild>{trigger ?? defaultTrigger}</DialogTrigger>
      <DialogContent className="max-w-4xl overflow-y-auto max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>{price.priceData.display_name?.trim() || price.modelName}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{price.modelName}</span>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <section className="space-y-3">
            <div className="text-sm font-medium">{t("details.coreFieldsTitle")}</div>
            <div className="grid gap-3 md:grid-cols-2">
              {coreEntries.map((entry) => (
                <FieldRow key={entry.path} entry={entry} t={t} />
              ))}
            </div>
          </section>

          <DynamicPricingSummary priceData={price.priceData} />

          {additionalBillableEntries.length > 0 ? (
            <details className="rounded-md border border-white/10 bg-white/[0.02] p-3">
              <summary className="cursor-pointer text-sm font-medium">
                {t("details.additionalBillableTitle")}
              </summary>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                {additionalBillableEntries.map((entry) => (
                  <FieldRow key={entry.path} entry={entry} t={t} />
                ))}
              </div>
            </details>
          ) : null}

          {additionalMetadataEntries.length > 0 ? (
            <details className="rounded-md border border-white/10 bg-white/[0.02] p-3">
              <summary className="cursor-pointer text-sm font-medium">
                {t("details.additionalMetadataTitle")}
              </summary>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                {additionalMetadataEntries.map((entry) => (
                  <FieldRow key={entry.path} entry={entry} t={t} />
                ))}
              </div>
            </details>
          ) : null}

          {providerGroups.length > 0 ? (
            <section className="space-y-3">
              <div className="text-sm font-medium">{t("details.providerPricingTitle")}</div>
              {providerGroups.map(([providerKey, groupEntries]) => (
                <details
                  key={providerKey}
                  className="rounded-md border border-white/10 bg-white/[0.02] p-3"
                >
                  <summary className="cursor-pointer text-sm font-medium">{providerKey}</summary>
                  {groupEntries.length > 0 ? (
                    <div className="mt-3 grid gap-3 md:grid-cols-2">
                      {groupEntries.map((entry) => (
                        <FieldRow key={entry.path} entry={entry} t={t} />
                      ))}
                    </div>
                  ) : null}
                  <ProviderDynamicPricing
                    node={price.priceData.pricing?.[providerKey]}
                    // 手动价格的定价解析从不应用供应商节点，节点内的阶梯 / 分时规则不会生效
                    notApplied={price.source === "manual"}
                  />
                </details>
              ))}
            </section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
