"use client";

import { Loader2, Pencil, Plus, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { upsertSingleModelPrice } from "@/lib/api-client/v1/actions/model-prices";
import { useDebounce } from "@/lib/hooks/use-debounce";
import { cn } from "@/lib/utils";
import { isValidTimezone } from "@/lib/utils/dynamic-pricing";
import {
  buildTiersFromRows,
  buildWindowsFromRows,
  type DynamicPricingFormError,
  findDynamicPricingConflict,
  mergeDynamicPricingIntoExtra,
  type TierFormRow,
  tierRowsFromPriceData,
  type WindowFormRow,
  windowRowsFromPriceData,
} from "@/lib/utils/dynamic-pricing-form";
import { getEditableExtraPriceData } from "@/lib/utils/model-price-fields";
import type { LongContextPricing, ModelPrice } from "@/types/model-price";
import {
  DynamicPricingEditor,
  formatDynamicPricingError,
  formatServerDynamicPricingError,
  parseDynamicPricingErrorLocation,
  type ServerDynamicPricingErrorParams,
} from "./dynamic-pricing-editor";

interface ModelPriceDrawerProps {
  mode: "create" | "edit";
  initialData?: ModelPrice;
  trigger?: React.ReactNode;
  onSuccess?: () => void;
  defaultOpen?: boolean;
}

type ModelMode = "chat" | "image_generation" | "completion" | "responses";

type PrefillStatus = "idle" | "loading" | "loaded" | "error";

const EXTRA_FIELDS_JSON_PLACEHOLDER = JSON.stringify({ input_cost_per_second: 0.5 }, null, 2);

/** 非空且不是非负数时为无效输入（留空表示不设置该价格） */
function isInvalidPriceInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parsed = Number(trimmed);
  return !Number.isFinite(parsed) || parsed < 0;
}

function parsePricePerMillionToPerToken(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed / 1000000;
}

function parsePrice(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

const INVALID_DYNAMIC_PRICING = "INVALID_DYNAMIC_PRICING";
const INVALID_PRICE = "INVALID_PRICE";

/** 服务端价格字段 -> 抽屉中对应的输入框 id（高级字段里的价格没有对应输入框） */
const PRICE_FIELD_INPUT_ID: Record<string, string> = {
  input_cost_per_request: "inputPricePerRequest",
  input_cost_per_token: "inputPrice",
  output_cost_per_token: "outputPrice",
  output_cost_per_image: "outputPriceImage",
  cache_read_input_token_cost: "cacheReadPrice",
  cache_creation_input_token_cost: "cacheCreation5mPrice",
  cache_creation_input_token_cost_above_1hr: "cacheCreation1hPrice",
};

/** 高级字段 JSON 中可用于预览平铺长上下文价的对象；JSON 无效时返回 null */
function parseFlatPriceData(json: string): Record<string, unknown> | null {
  if (!json.trim()) return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatImagePrice(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value.toString() : "";
}

const CACHE_PRICE_KEYS = [
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
] as const;

type TierErrorField = Extract<DynamicPricingFormError, { kind: "tier" }>["field"];
type WindowErrorField = Extract<DynamicPricingFormError, { kind: "window" }>["field"];

const SERVER_TIER_FIELD: Record<string, TierErrorField> = {
  threshold_tokens: "thresholdTokens",
  duplicate_threshold: "duplicate",
};

const SERVER_WINDOW_FIELD: Record<string, WindowErrorField> = {
  start: "start",
  end: "end",
  timezone: "timezone",
  days: "days",
  effective_from: "effectiveFrom",
  effective_until: "effectiveUntil",
  effective_range: "effectiveRange",
};

/** 服务端错误参数：优先 field/index/reason，兼容只返回 location 字符串的旧格式 */
function readServerDynamicPricingParams(
  params: Record<string, unknown> | undefined
): ServerDynamicPricingErrorParams | null {
  if (!params) return null;
  if (typeof params.field === "string") {
    const index = typeof params.index === "string" ? Number(params.index) : params.index;
    return { field: params.field, index, reason: params.reason };
  }
  if (typeof params.location === "string") {
    return parseDynamicPricingErrorLocation(params.location);
  }
  return null;
}

function formatPerTokenPriceToPerMillion(value?: number): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "";
  }
  return (value * 1000000).toString();
}

/**
 * 模型价格添加/编辑抽屉（右侧）
 */
export function ModelPriceDrawer({
  mode,
  initialData,
  trigger,
  onSuccess,
  defaultOpen = false,
}: ModelPriceDrawerProps) {
  const t = useTranslations("settings.prices");
  const tCommon = useTranslations("settings.common");
  const tDynamic = useTranslations("settings.prices.dynamicPricing");

  const [open, setOpen] = useState(defaultOpen);
  const [loading, setLoading] = useState(false);

  // 表单状态
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [modelMode, setModelMode] = useState<ModelMode>("chat");
  const [provider, setProvider] = useState("");
  const [supportsPromptCaching, setSupportsPromptCaching] = useState(false);
  const [inputPrice, setInputPrice] = useState("");
  // token 输出价（$/M）与按图价（$/img）分开保存：切换模式时各自保留编辑内容，提交时各按自己的单位
  const [outputPrice, setOutputPrice] = useState("");
  const [outputImagePrice, setOutputImagePrice] = useState("");
  const [inputPricePerRequest, setInputPricePerRequest] = useState("");
  const [cacheReadPrice, setCacheReadPrice] = useState("");
  const [cacheCreation5mPrice, setCacheCreation5mPrice] = useState("");
  const [cacheCreation1hPrice, setCacheCreation1hPrice] = useState("");
  const [extraFieldsJson, setExtraFieldsJson] = useState("");
  const [tierRows, setTierRows] = useState<TierFormRow[]>([]);
  // 基础价格输入框的校验错误（输入框 id）；非空的负数或非数字会阻止保存
  const [priceFieldError, setPriceFieldError] = useState<string | null>(null);
  // 浏览器无法解析的数字输入（validity.badInput，如 "1e"）：value 为空串，不能当作“留空”
  const [badPriceInputs, setBadPriceInputs] = useState<ReadonlySet<string>>(() => new Set());
  const markBadPriceInput = useCallback((id: string, target: HTMLInputElement) => {
    const bad = Boolean(target.validity?.badInput);
    setBadPriceInputs((current) => {
      if (current.has(id) === bad) return current;
      const next = new Set(current);
      if (bad) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const [windowRows, setWindowRows] = useState<WindowFormRow[]>([]);
  const [dynamicPricingError, setDynamicPricingError] = useState<DynamicPricingFormError | null>(
    null
  );

  // 预填充搜索（仅 create 模式显示）
  const [prefillQuery, setPrefillQuery] = useState("");
  const [prefillStatus, setPrefillStatus] = useState<PrefillStatus>("idle");
  const [prefillResults, setPrefillResults] = useState<ModelPrice[]>([]);
  const debouncedPrefillQuery = useDebounce(prefillQuery, 300);

  const resetForm = useCallback(() => {
    setModelName("");
    setDisplayName("");
    setModelMode("chat");
    setProvider("");
    setSupportsPromptCaching(false);
    setInputPrice("");
    setOutputPrice("");
    setInputPricePerRequest("");
    setCacheReadPrice("");
    setCacheCreation5mPrice("");
    setCacheCreation1hPrice("");
    setExtraFieldsJson("");
    setTierRows([]);
    setPriceFieldError(null);
    setBadPriceInputs(new Set());
    setOutputImagePrice("");
    setWindowRows([]);
    setDynamicPricingError(null);
    setPrefillQuery("");
    setPrefillStatus("idle");
    setPrefillResults([]);
  }, []);

  const applyPrefill = useCallback((selected: ModelPrice) => {
    setBadPriceInputs(new Set());
    setPriceFieldError(null);
    setModelName(selected.modelName);
    setDisplayName(selected.priceData.display_name?.trim() || "");
    setModelMode((selected.priceData.mode as ModelMode) || "chat");
    setProvider(selected.priceData.litellm_provider?.trim() || "");
    // 显式的 supports_prompt_caching 原样保留；只有未设置时才按已有缓存价推断，
    // 否则保存时会静默丢弃这些价格
    const explicitCaching = selected.priceData.supports_prompt_caching;
    setSupportsPromptCaching(
      typeof explicitCaching === "boolean"
        ? explicitCaching
        : CACHE_PRICE_KEYS.some((key) => typeof selected.priceData[key] === "number")
    );

    setInputPrice(formatPerTokenPriceToPerMillion(selected.priceData.input_cost_per_token));
    setOutputPrice(formatPerTokenPriceToPerMillion(selected.priceData.output_cost_per_token));
    setOutputImagePrice(formatImagePrice(selected.priceData.output_cost_per_image));

    setInputPricePerRequest(
      typeof selected.priceData.input_cost_per_request === "number"
        ? selected.priceData.input_cost_per_request.toString()
        : ""
    );
    setCacheReadPrice(
      formatPerTokenPriceToPerMillion(selected.priceData.cache_read_input_token_cost)
    );
    setCacheCreation5mPrice(
      formatPerTokenPriceToPerMillion(selected.priceData.cache_creation_input_token_cost)
    );
    setCacheCreation1hPrice(
      formatPerTokenPriceToPerMillion(selected.priceData.cache_creation_input_token_cost_above_1hr)
    );
    setTierRows(tierRowsFromPriceData(selected.priceData));
    setWindowRows(windowRowsFromPriceData(selected.priceData));
    setDynamicPricingError(null);
    const extraPriceData = getEditableExtraPriceData(selected.priceData);
    setExtraFieldsJson(
      Object.keys(extraPriceData).length > 0 ? JSON.stringify(extraPriceData, null, 2) : ""
    );
  }, []);

  // 当抽屉打开或初始数据变化时，重置表单
  useEffect(() => {
    if (!open) {
      return;
    }

    if (mode === "edit" && initialData) {
      applyPrefill(initialData);
      return;
    }

    resetForm();
  }, [open, mode, initialData, applyPrefill, resetForm]);

  useEffect(() => {
    if (!open || mode !== "create") {
      return;
    }

    if (!prefillQuery.trim()) {
      setPrefillResults([]);
      setPrefillStatus("idle");
    }
  }, [mode, open, prefillQuery]);

  useEffect(() => {
    if (!open || mode !== "create") {
      return;
    }

    const query = debouncedPrefillQuery.trim();
    if (!query) {
      return;
    }

    let cancelled = false;
    const fetchPrefillResults = async () => {
      setPrefillStatus("loading");
      setPrefillResults([]);
      try {
        const params = new URLSearchParams();
        params.set("page", "1");
        params.set("pageSize", "10");
        params.set("search", query);
        const response = await fetch(`/api/prices?${params.toString()}`, { cache: "no-store" });
        const payload = await response.json();
        if (!payload?.ok) {
          throw new Error(payload?.error || "unknown error");
        }

        const data: ModelPrice[] = payload.data?.data ?? [];
        if (!cancelled) {
          setPrefillResults(data);
          setPrefillStatus("loaded");
        }
      } catch (error) {
        console.error("搜索模型失败:", error);
        if (!cancelled) {
          setPrefillResults([]);
          setPrefillStatus("error");
        }
      }
    };

    fetchPrefillResults();

    return () => {
      cancelled = true;
    };
  }, [mode, open, debouncedPrefillQuery]);

  const updateTierRows = (rows: TierFormRow[]) => {
    setTierRows(rows);
    setDynamicPricingError(null);
  };
  const updateWindowRows = (rows: WindowFormRow[]) => {
    setWindowRows(rows);
    setDynamicPricingError(null);
  };

  /** 保存失败提示：动态定价校验错误按参数本地化，并高亮对应的编辑器行 */
  const describeSaveError = (
    result: { error?: string; errorCode?: string; errorParams?: Record<string, unknown> },
    submittedTiers: LongContextPricing[]
  ): string => {
    const fallback = result.error || t("toast.saveFailed");
    if (result.errorCode === INVALID_PRICE) {
      const field = result.errorParams?.field;
      if (typeof field !== "string" || !field) return fallback;
      const inputId = PRICE_FIELD_INPUT_ID[field];
      if (inputId) setPriceFieldError(inputId);
      return tDynamic("errors.invalidPriceField", { field });
    }
    if (result.errorCode !== INVALID_DYNAMIC_PRICING) return fallback;
    const params = readServerDynamicPricingParams(result.errorParams);
    if (!params) return fallback;

    let displayIndex: number | undefined;
    const index = typeof params.index === "number" ? params.index : undefined;
    if (params.field === "long_context_pricing_tiers" && index !== undefined) {
      // 提交前按阈值排过序，按阈值换算回编辑器行号
      const threshold = submittedTiers[index]?.threshold_tokens;
      const rowIndex = tierRows.findIndex((row) => Number(row.thresholdTokens) === threshold);
      if (rowIndex >= 0) {
        displayIndex = rowIndex;
        setDynamicPricingError({
          kind: "tier",
          index: rowIndex,
          field: SERVER_TIER_FIELD[String(params.reason)] ?? "price",
        });
      }
    } else if (params.field === "time_based_pricing" && index !== undefined) {
      if (index < windowRows.length) {
        setDynamicPricingError({
          kind: "window",
          index,
          field: SERVER_WINDOW_FIELD[String(params.reason)] ?? "multiplier",
        });
      }
    }
    return formatServerDynamicPricingError(params, tDynamic, displayIndex) ?? fallback;
  };

  const flatPriceData = useMemo(() => parseFlatPriceData(extraFieldsJson), [extraFieldsJson]);

  // 切换 token / 图片模式会卸载部分价格输入框；它们上的“无法解析”标记与错误高亮随之清除，
  // 否则隐藏的输入框会继续阻止保存，重新挂载后的空输入框也会一直被标为无效
  const handleModelModeChange = (value: ModelMode) => {
    const wasImage = modelMode === "image_generation";
    const isImage = value === "image_generation";
    setModelMode(value);
    if (wasImage === isImage) return;
    const unmounted = wasImage ? ["outputPriceImage"] : ["inputPrice", "outputPrice"];
    setBadPriceInputs((current) => {
      if (!unmounted.some((id) => current.has(id))) return current;
      const next = new Set(current);
      for (const id of unmounted) next.delete(id);
      return next;
    });
    if (priceFieldError && unmounted.includes(priceFieldError)) setPriceFieldError(null);
  };

  const handleSubmit = async () => {
    if (!modelName.trim()) {
      toast.error(t("form.modelNameRequired"));
      return;
    }

    // 留空表示不设置；非空但不是非负数时阻止保存，避免无效输入被当作“未设置”而静默删除已有价格
    const priceInputs: Array<[string, string, string]> = [
      ["inputPricePerRequest", inputPricePerRequest, "form.requestPrice"],
      ["inputPrice", inputPrice, "form.inputPrice"],
      ["outputPrice", outputPrice, "form.outputPrice"],
      ["outputPriceImage", outputImagePrice, "form.outputPriceImage"],
      // 缓存价与 supports_prompt_caching 无关，始终保存，因此始终校验
      ["cacheReadPrice", cacheReadPrice, "form.cacheReadPrice"],
      ["cacheCreation5mPrice", cacheCreation5mPrice, "form.cacheCreationPrice5m"],
      ["cacheCreation1hPrice", cacheCreation1hPrice, "form.cacheCreationPrice1h"],
    ];
    const invalidPrice = priceInputs.find(
      ([id, value]) => badPriceInputs.has(id) || isInvalidPriceInput(value)
    );
    setPriceFieldError(invalidPrice ? invalidPrice[0] : null);
    if (invalidPrice) {
      toast.error(t("form.invalidPrice", { field: t(invalidPrice[2]) }));
      return;
    }

    // 图片生成模式下仍有阶梯时编辑器保持可见（见 showTiers），因此始终按可见行校验
    const tiersResult = buildTiersFromRows(tierRows);
    const windowsResult = buildWindowsFromRows(windowRows, isValidTimezone);
    const formError = !tiersResult.ok
      ? tiersResult.error
      : !windowsResult.ok
        ? windowsResult.error
        : null;
    setDynamicPricingError(formError);
    if (formError) {
      toast.error(formatDynamicPricingError(formError, tDynamic));
      return;
    }

    let extraFields: Record<string, unknown> = {};
    if (extraFieldsJson.trim()) {
      try {
        const parsed = JSON.parse(extraFieldsJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
        extraFields = parsed as Record<string, unknown>;
      } catch {
        toast.error(tDynamic("errors.advancedJson"));
        return;
      }
    }
    const tiers: LongContextPricing[] = tiersResult.ok
      ? [...tiersResult.value].sort((a, b) => a.threshold_tokens - b.threshold_tokens)
      : [];
    const conflict = findDynamicPricingConflict(
      extraFields,
      tiers.length > 0,
      windowRows.length > 0
    );
    if (conflict) {
      toast.error(
        tDynamic(conflict === "tiers" ? "errors.jsonConflictTiers" : "errors.jsonConflictWindows")
      );
      return;
    }
    const windows = windowsResult.ok ? windowsResult.value : [];
    const mergedExtraFields = mergeDynamicPricingIntoExtra(extraFields, tiers, windows);
    const mergedExtraFieldsJson =
      Object.keys(mergedExtraFields).length > 0 ? JSON.stringify(mergedExtraFields) : "";

    setLoading(true);

    try {
      // 三个价格各自独立：当前模式隐藏的价格（含切换前的编辑）也按自己的单位提交，不会丢失或串用
      const inputCostPerToken = parsePricePerMillionToPerToken(inputPrice);
      const outputCostPerToken = parsePricePerMillionToPerToken(outputPrice);
      const outputCostPerImage = parsePrice(outputImagePrice);

      const inputCostPerRequest = parsePrice(inputPricePerRequest);

      // 服务端整条替换记录：关闭缓存能力开关时也原样提交已有缓存价（输入框仍可见但禁用），
      // 否则一次无关的编辑就会删掉缓存价，计费回退到输入价 x 0.1。只有管理员清空输入框才删除
      const cacheReadCostPerToken = parsePricePerMillionToPerToken(cacheReadPrice);
      const cacheCreation5mCostPerToken = parsePricePerMillionToPerToken(cacheCreation5mPrice);
      const cacheCreation1hCostPerToken = parsePricePerMillionToPerToken(cacheCreation1hPrice);

      const result = await upsertSingleModelPrice({
        modelName: modelName.trim(),
        displayName: displayName.trim() || undefined,
        mode: modelMode,
        litellmProvider: provider.trim() || undefined,
        supportsPromptCaching,
        inputCostPerToken,
        outputCostPerToken,
        outputCostPerImage,
        inputCostPerRequest,
        cacheReadInputTokenCost: cacheReadCostPerToken,
        cacheCreationInputTokenCost: cacheCreation5mCostPerToken,
        cacheCreationInputTokenCostAbove1hr: cacheCreation1hCostPerToken,
        extraFieldsJson: mergedExtraFieldsJson,
      });

      if (!result.ok) {
        toast.error(describeSaveError(result, tiers));
        return;
      }

      toast.success(mode === "create" ? t("toast.createSuccess") : t("toast.updateSuccess"));
      setOpen(false);
      onSuccess?.();
      window.dispatchEvent(new Event("price-data-updated"));
    } catch (error) {
      console.error("保存失败:", error);
      toast.error(t("toast.saveFailed"));
    } finally {
      setLoading(false);
    }
  };

  const defaultTrigger =
    mode === "create" ? (
      <Button variant="outline" size="sm">
        <Plus className="h-4 w-4 mr-2" />
        {t("addModel")}
      </Button>
    ) : (
      <Button variant="ghost" size="sm">
        <Pencil className="h-4 w-4 mr-2" />
        {t("actions.edit")}
      </Button>
    );

  const isPrefillVisible = mode === "create";

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{trigger || defaultTrigger}</SheetTrigger>
      <SheetContent side="right" className="w-[90vw] sm:w-[560px] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{mode === "create" ? t("addModel") : t("editModel")}</SheetTitle>
          <SheetDescription>
            {mode === "create" ? t("addModelDescription") : t("editModelDescription")}
          </SheetDescription>
        </SheetHeader>

        <div className="space-y-6 p-4 pt-0">
          {isPrefillVisible && (
            <div className="space-y-2">
              <Label htmlFor="prefill-search">{t("drawer.prefillLabel")}</Label>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="prefill-search"
                  value={prefillQuery}
                  onChange={(event) => setPrefillQuery(event.target.value)}
                  placeholder={t("searchPlaceholder")}
                  className="pl-9 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50"
                  disabled={loading}
                />
              </div>

              {prefillStatus !== "idle" && (
                <Command
                  shouldFilter={false}
                  className="rounded-md border border-white/10 bg-white/[0.02]"
                >
                  <CommandList className="max-h-56">
                    <CommandEmpty>
                      {prefillStatus === "loading" ? (
                        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                          <Loader2 className="h-4 w-4 animate-spin" />
                          <span>{tCommon("loading")}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {prefillStatus === "error"
                            ? t("drawer.prefillFailed")
                            : t("drawer.prefillEmpty")}
                        </span>
                      )}
                    </CommandEmpty>
                    <CommandGroup>
                      {prefillResults.map((item) => {
                        const name = item.priceData.display_name?.trim() || item.modelName;
                        const providerName = item.priceData.litellm_provider?.trim() || "";
                        return (
                          <CommandItem
                            key={item.id}
                            value={`${name} ${item.modelName} ${providerName}`.trim()}
                            onSelect={() => applyPrefill(item)}
                            disabled={loading}
                            className="cursor-pointer"
                          >
                            <div className="flex w-full items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="truncate text-sm font-medium">{name}</div>
                                <div className="truncate font-mono text-xs text-muted-foreground">
                                  {item.modelName}
                                </div>
                              </div>
                              <div className="shrink-0 flex items-center gap-2">
                                {providerName ? (
                                  <Badge variant="secondary" className="font-mono text-xs">
                                    {providerName}
                                  </Badge>
                                ) : null}
                                {item.source === "manual" ? (
                                  <Badge variant="outline">{t("badges.local")}</Badge>
                                ) : null}
                              </div>
                            </div>
                          </CommandItem>
                        );
                      })}
                    </CommandGroup>
                  </CommandList>
                </Command>
              )}
            </div>
          )}

          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="modelName">{t("form.modelName")}</Label>
              <Input
                id="modelName"
                value={modelName}
                onChange={(e) => setModelName(e.target.value)}
                placeholder={t("form.modelNamePlaceholder")}
                className="bg-white/[0.02] border-white/10 focus:border-[#E25706]/50"
                disabled={mode === "edit" || loading}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="displayName">{t("form.displayName")}</Label>
              <Input
                id="displayName"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t("form.displayNamePlaceholder")}
                className="bg-white/[0.02] border-white/10 focus:border-[#E25706]/50"
                disabled={loading}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="modelMode">{t("form.type")}</Label>
              <Select value={modelMode} onValueChange={handleModelModeChange} disabled={loading}>
                <SelectTrigger id="modelMode" className="bg-white/[0.02] border-white/10">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="chat">{t("table.typeChat")}</SelectItem>
                  <SelectItem value="image_generation">{t("table.typeImage")}</SelectItem>
                  <SelectItem value="completion">{t("table.typeCompletion")}</SelectItem>
                  <SelectItem value="responses">{t("table.typeResponses")}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="provider">{t("form.provider")}</Label>
              <Input
                id="provider"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                placeholder={t("form.providerPlaceholder")}
                className="bg-white/[0.02] border-white/10 focus:border-[#E25706]/50"
                disabled={loading}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="inputPricePerRequest">{t("form.requestPrice")}</Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                  $
                </span>
                <Input
                  id="inputPricePerRequest"
                  type="number"
                  min="0"
                  step="any"
                  value={inputPricePerRequest}
                  onChange={(e) => {
                    setInputPricePerRequest(e.target.value);
                    if (priceFieldError === "inputPricePerRequest") setPriceFieldError(null);
                    markBadPriceInput("inputPricePerRequest", e.target);
                  }}
                  placeholder="0.00"
                  aria-invalid={priceFieldError === "inputPricePerRequest" || undefined}
                  className={cn(
                    "pl-7 pr-12 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                    priceFieldError === "inputPricePerRequest" &&
                      "border-red-500/70 focus:border-red-500"
                  )}
                  disabled={loading}
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                  /req
                </span>
              </div>
            </div>

            {modelMode !== "image_generation" && (
              <div className="space-y-2">
                <Label htmlFor="inputPrice">{t("form.inputPrice")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="inputPrice"
                    type="number"
                    min="0"
                    step="any"
                    value={inputPrice}
                    onChange={(e) => {
                      setInputPrice(e.target.value);
                      if (priceFieldError === "inputPrice") setPriceFieldError(null);
                      markBadPriceInput("inputPrice", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "inputPrice" || undefined}
                    className={cn(
                      "pl-7 pr-12 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "inputPrice" && "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /M
                  </span>
                </div>
              </div>
            )}

            {modelMode === "image_generation" ? (
              <div className="space-y-2">
                <Label htmlFor="outputPriceImage">{t("form.outputPriceImage")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="outputPriceImage"
                    type="number"
                    min="0"
                    step="any"
                    value={outputImagePrice}
                    onChange={(e) => {
                      setOutputImagePrice(e.target.value);
                      if (priceFieldError === "outputPriceImage") setPriceFieldError(null);
                      markBadPriceInput("outputPriceImage", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "outputPriceImage" || undefined}
                    className={cn(
                      "pl-7 pr-16 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "outputPriceImage" &&
                        "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /img
                  </span>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="outputPrice">{t("form.outputPrice")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="outputPrice"
                    type="number"
                    min="0"
                    step="any"
                    value={outputPrice}
                    onChange={(e) => {
                      setOutputPrice(e.target.value);
                      if (priceFieldError === "outputPrice") setPriceFieldError(null);
                      markBadPriceInput("outputPrice", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "outputPrice" || undefined}
                    className={cn(
                      "pl-7 pr-16 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "outputPrice" && "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /M
                  </span>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-md border border-white/10 bg-white/[0.02] p-3">
              <div className="space-y-1">
                <div className="text-sm font-medium">{t("capabilities.promptCaching")}</div>
                <div className="text-xs text-muted-foreground">{t("drawer.promptCachingHint")}</div>
              </div>
              <Switch
                checked={supportsPromptCaching}
                onCheckedChange={setSupportsPromptCaching}
                disabled={loading}
                aria-label={t("capabilities.promptCaching")}
              />
            </div>

            <div className="space-y-4 rounded-md border border-white/10 bg-white/[0.02] p-3">
              <div className="text-sm font-medium">{t("drawer.cachePricingTitle")}</div>

              <div className="space-y-2">
                <Label htmlFor="cacheReadPrice">{t("form.cacheReadPrice")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="cacheReadPrice"
                    type="number"
                    min="0"
                    step="any"
                    value={cacheReadPrice}
                    onChange={(e) => {
                      setCacheReadPrice(e.target.value);
                      if (priceFieldError === "cacheReadPrice") setPriceFieldError(null);
                      markBadPriceInput("cacheReadPrice", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "cacheReadPrice" || undefined}
                    className={cn(
                      "pl-7 pr-12 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "cacheReadPrice" &&
                        "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading || !supportsPromptCaching}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /M
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="cacheCreation5mPrice">{t("form.cacheCreationPrice5m")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="cacheCreation5mPrice"
                    type="number"
                    min="0"
                    step="any"
                    value={cacheCreation5mPrice}
                    onChange={(e) => {
                      setCacheCreation5mPrice(e.target.value);
                      if (priceFieldError === "cacheCreation5mPrice") setPriceFieldError(null);
                      markBadPriceInput("cacheCreation5mPrice", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "cacheCreation5mPrice" || undefined}
                    className={cn(
                      "pl-7 pr-12 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "cacheCreation5mPrice" &&
                        "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading || !supportsPromptCaching}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /M
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="cacheCreation1hPrice">{t("form.cacheCreationPrice1h")}</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                    $
                  </span>
                  <Input
                    id="cacheCreation1hPrice"
                    type="number"
                    min="0"
                    step="any"
                    value={cacheCreation1hPrice}
                    onChange={(e) => {
                      setCacheCreation1hPrice(e.target.value);
                      if (priceFieldError === "cacheCreation1hPrice") setPriceFieldError(null);
                      markBadPriceInput("cacheCreation1hPrice", e.target);
                    }}
                    placeholder="0.00"
                    aria-invalid={priceFieldError === "cacheCreation1hPrice" || undefined}
                    className={cn(
                      "pl-7 pr-12 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50",
                      priceFieldError === "cacheCreation1hPrice" &&
                        "border-red-500/70 focus:border-red-500"
                    )}
                    disabled={loading || !supportsPromptCaching}
                  />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                    /M
                  </span>
                </div>
              </div>
            </div>

            <DynamicPricingEditor
              tierRows={tierRows}
              onTierRowsChange={updateTierRows}
              windowRows={windowRows}
              onWindowRowsChange={updateWindowRows}
              basePrices={{
                // token 价与按图价是独立的状态：图片模式下隐藏的 token 价仍会保存并参与计费，
                // 因此阶梯占位始终按 token 价推导（按图价不参与）
                input: inputPrice,
                output: outputPrice,
                // 缓存价无论能力开关如何都会保存并参与计费
                cacheRead: cacheReadPrice,
                cacheWrite5m: cacheCreation5mPrice,
                cacheWrite1h: cacheCreation1hPrice,
              }}
              // 图片生成模式默认隐藏阶梯；已有阶梯时保持可见，便于查看或删除，避免隐藏行导致无法保存
              showTiers={modelMode !== "image_generation" || tierRows.length > 0}
              flatPriceData={flatPriceData}
              disabled={loading}
              error={dynamicPricingError}
            />

            <details className="rounded-md border border-white/10 bg-white/[0.02] p-3">
              <summary className="cursor-pointer text-sm font-medium">
                {t("drawer.advancedFieldsTitle")}
              </summary>
              <div className="mt-3 space-y-2">
                <Label htmlFor="extraFieldsJson">{t("drawer.advancedFieldsJson")}</Label>
                <Textarea
                  id="extraFieldsJson"
                  value={extraFieldsJson}
                  onChange={(event) => setExtraFieldsJson(event.target.value)}
                  placeholder={EXTRA_FIELDS_JSON_PLACEHOLDER}
                  className="min-h-32 bg-white/[0.02] border-white/10 focus:border-[#E25706]/50 font-mono text-xs"
                  disabled={loading}
                />
                <p className="text-xs text-muted-foreground">{t("drawer.advancedFieldsHint")}</p>
              </div>
            </details>
          </div>
        </div>

        <SheetFooter className="sticky bottom-0 border-t border-white/10 bg-background">
          <div className="flex w-full items-center justify-end gap-2">
            <Button variant="outline" onClick={() => setOpen(false)} disabled={loading}>
              {tCommon("cancel")}
            </Button>
            <Button
              onClick={handleSubmit}
              disabled={loading}
              className="bg-[#E25706] hover:bg-[#E25706]/90"
            >
              {loading && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {tCommon("confirm")}
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
