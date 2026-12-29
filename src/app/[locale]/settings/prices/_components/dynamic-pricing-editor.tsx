"use client";

import { ArrowDown, ArrowUp, Check, ChevronsUpDown, Plus, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isTimeBasedPricingWindowActive, parseClockMinutes } from "@/lib/utils/dynamic-pricing";
import {
  clearTierRawMultiplier,
  createEmptyTierRow,
  createEmptyWindowRow,
  type DynamicPricingFormError,
  formatTokenCount,
  getTierInheritedPrice,
  getTierRawMultipliers,
  resolveFlatTierSupplement,
  TIER_IMAGE_FIELDS,
  TIER_PRICE_FIELDS,
  TIER_PRIORITY_FIELDS,
  type TierFormRow,
  type TierImageField,
  type TierPriceField,
  type TierPriorityField,
  updateBadInput,
  WINDOW_MULTIPLIER_FIELDS,
  type WindowFormRow,
  type WindowMultiplierField,
} from "@/lib/utils/dynamic-pricing-form";

type Translator = ReturnType<typeof useTranslations<"settings.prices.dynamicPricing">>;

const PINNED_TIMEZONES = ["Asia/Shanghai", "UTC"];
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKENDS = [6, 7];

const TIER_PRICE_LABEL_KEY: Record<TierPriceField, string> = {
  input: "tiers.priceInput",
  output: "tiers.priceOutput",
  cacheRead: "tiers.priceCacheRead",
  cacheWrite5m: "tiers.priceCacheWrite5m",
  cacheWrite1h: "tiers.priceCacheWrite1h",
};

const TIER_PRIORITY_LABEL_KEY: Record<TierPriorityField, string> = {
  input: "tiers.priceInput",
  output: "tiers.priceOutput",
  cacheRead: "tiers.priceCacheRead",
};

const TIER_IMAGE_LABEL_KEY: Record<TierImageField, string> = {
  input: "tiers.imageInput",
  output: "tiers.imageOutput",
};

/**
 * 行内的可折叠分组：开合由用户控制；有已存数据或出错时自动展开（不会在编辑途中因内容清空而收起）。
 */
function AutoOpenDetails({
  autoOpen,
  summary,
  children,
  testId,
}: {
  autoOpen: boolean;
  summary: string;
  children: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(autoOpen);
  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);
  return (
    <details
      data-testid={testId}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-xs text-muted-foreground">{summary}</summary>
      {children}
    </details>
  );
}

const WINDOW_MULTIPLIER_LABEL_KEY: Record<WindowMultiplierField, string> = {
  input: "windows.multiplierInput",
  output: "windows.multiplierOutput",
  cacheCreation: "windows.multiplierCacheCreation",
  cacheRead: "windows.multiplierCacheRead",
};

const ACTIVE_CLOCK_REFRESH_MS = 30_000;
const EFFECTIVE_PLACEHOLDER = "2027-01-01T00:00:00+08:00";

function hasWindowMultiplier(row: WindowFormRow): boolean {
  return [row.multiplier, ...WINDOW_MULTIPLIER_FIELDS.map((field) => row.multipliers[field])].some(
    (value) => {
      const trimmed = value.trim();
      if (!trimmed) return false;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed >= 0;
    }
  );
}

/** 与计费一致：按顺序第一个有倍率且当前生效的窗口；没有返回 -1 */
export function findActiveWindowIndex(rows: WindowFormRow[], now: Date): number {
  return rows.findIndex(
    (row) =>
      hasWindowMultiplier(row) &&
      parseClockMinutes(row.start) !== null &&
      parseClockMinutes(row.end) !== null &&
      isTimeBasedPricingWindowActive(
        {
          ...row.raw,
          timezone: row.timezone,
          start: row.start,
          end: row.end,
          days: row.days,
          effective_from: row.effectiveFrom.trim() || undefined,
          effective_until: row.effectiveUntil.trim() || undefined,
        },
        now
      )
  );
}

const INPUT_CLASS = "bg-white/[0.02] border-white/10 focus:border-[#E25706]/50";
const ERROR_CLASS = "border-red-500/70 focus:border-red-500";

function listTimezones(): string[] {
  const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] })
    .supportedValuesOf;
  const all = typeof supportedValuesOf === "function" ? supportedValuesOf("timeZone") : [];
  return [...PINNED_TIMEZONES, ...all.filter((zone) => !PINNED_TIMEZONES.includes(zone))];
}

function rangeHint(start: string, end: string, t: Translator): string | null {
  const startMinutes = parseClockMinutes(start);
  const endMinutes = parseClockMinutes(end);
  if (startMinutes === null || endMinutes === null) return null;
  if (startMinutes === endMinutes) return t("windows.allDay");
  if (startMinutes > endMinutes) return t("windows.crossesMidnight");
  return null;
}

function TimezonePicker({
  value,
  onChange,
  disabled,
  invalid,
  t,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  t: Translator;
}) {
  const [open, setOpen] = useState(false);
  const zones = useMemo(listTimezones, []);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          className={cn("w-full justify-between font-normal", INPUT_CLASS, invalid && ERROR_CLASS)}
        >
          <span className="truncate">{value || "UTC"}</span>
          <ChevronsUpDown className="h-4 w-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
        <Command>
          <CommandInput placeholder={t("windows.timezoneSearch")} />
          <CommandList>
            <CommandEmpty>{t("windows.timezoneEmpty")}</CommandEmpty>
            <CommandGroup>
              {zones.map((zone) => (
                <CommandItem
                  key={zone}
                  value={zone}
                  onSelect={() => {
                    onChange(zone);
                    setOpen(false);
                  }}
                >
                  <Check
                    className={cn("mr-2 h-4 w-4", zone === value ? "opacity-100" : "opacity-0")}
                  />
                  {zone}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** 浏览器无法解析的数字输入（如 "1e"）会报告 value 为空串，需要单独识别 */
function isBadNumberInput(target: HTMLInputElement): boolean {
  return Boolean(target.validity?.badInput);
}

function PriceInput({
  id,
  label,
  value,
  placeholder,
  onChange,
  disabled,
  invalid,
}: {
  id: string;
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string, badInput: boolean) => void;
  disabled?: boolean;
  invalid?: boolean;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
        <Input
          id={id}
          type="number"
          min="0"
          step="any"
          value={value}
          onChange={(event) => onChange(event.target.value, isBadNumberInput(event.target))}
          placeholder={placeholder}
          className={cn("pl-7 pr-10", INPUT_CLASS, invalid && ERROR_CLASS)}
          disabled={disabled}
        />
        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">
          /M
        </span>
      </div>
    </div>
  );
}

export interface DynamicPricingEditorProps {
  tierRows: TierFormRow[];
  onTierRowsChange: (rows: TierFormRow[]) => void;
  windowRows: WindowFormRow[];
  onWindowRowsChange: (rows: WindowFormRow[]) => void;
  /** 基础价（每百万 token），用作阶梯价空输入的占位提示 */
  basePrices: Record<TierPriceField, string>;
  showTiers: boolean;
  /**
   * 用于预览旧版平铺长上下文价（*_above_200k_tokens / *_above_272k_tokens 与 model_family），
   * 通常来自高级字段 JSON；与档位同阈值时计费会用它们补足档位未指定的分类。
   */
  flatPriceData?: Record<string, unknown> | null;
  disabled?: boolean;
  error: DynamicPricingFormError | null;
}

export function DynamicPricingEditor({
  tierRows,
  onTierRowsChange,
  windowRows,
  onWindowRowsChange,
  basePrices,
  showTiers,
  flatPriceData,
  disabled,
  error,
}: DynamicPricingEditorProps) {
  const t = useTranslations("settings.prices.dynamicPricing");
  const errorRef = useRef<HTMLDivElement | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [tiersOpen, setTiersOpen] = useState(tierRows.length > 0);
  const [windowsOpen, setWindowsOpen] = useState(windowRows.length > 0);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), ACTIVE_CLOCK_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  // 抽屉回填数据后展开有内容的分组；之后的开合由用户控制
  const hasTierRows = tierRows.length > 0;
  const hasWindowRows = windowRows.length > 0;
  useEffect(() => {
    if (hasTierRows) setTiersOpen(true);
  }, [hasTierRows]);
  useEffect(() => {
    if (hasWindowRows) setWindowsOpen(true);
  }, [hasWindowRows]);

  // 出错时展开对应分组，确保能滚动到出错的卡片
  useEffect(() => {
    if (error?.kind === "tier") setTiersOpen(true);
    if (error?.kind === "window") setWindowsOpen(true);
  }, [error]);

  const activeWindowIndex = useMemo(
    () => findActiveWindowIndex(windowRows, now),
    [windowRows, now]
  );

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [error]);

  const updateTier = (index: number, patch: Partial<TierFormRow>) => {
    onTierRowsChange(tierRows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const updateWindow = (index: number, patch: Partial<WindowFormRow>) => {
    onWindowRowsChange(windowRows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const moveWindow = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= windowRows.length) return;
    const next = [...windowRows];
    [next[index], next[target]] = [next[target], next[index]];
    onWindowRowsChange(next);
  };

  const tierError = (index: number) =>
    error?.kind === "tier" && error.index === index ? error.field : null;
  const windowError = (index: number) =>
    error?.kind === "window" && error.index === index ? error.field : null;

  const tierPlaceholder = (row: TierFormRow, field: TierPriceField) => {
    const flat = resolveFlatTierSupplement(flatPriceData, Number(row.thresholdTokens.trim()), {
      cacheCreation: Boolean(basePrices.cacheWrite5m.trim()),
      cacheCreation1h: Boolean(basePrices.cacheWrite1h.trim() || basePrices.cacheWrite5m.trim()),
      cacheRead: Boolean(basePrices.cacheRead.trim()),
    });
    const inherited = getTierInheritedPrice(row, field, basePrices, flat);
    if (!inherited) return t("tiers.inheritBase");
    if (inherited.flat) return t("tiers.flatPlaceholder", { value: inherited.value });
    if (inherited.multiplier !== null && inherited.multiplier !== 1) {
      return t("tiers.derivedPlaceholder", {
        multiplier: Number(inherited.multiplier.toPrecision(6)),
        value: inherited.value,
      });
    }
    return t("tiers.inheritPlaceholder", { value: inherited.value });
  };

  return (
    <div className="space-y-4">
      {showTiers ? (
        <details
          className="rounded-md border border-white/10 bg-white/[0.02] p-3"
          open={tiersOpen}
          onToggle={(event) => setTiersOpen(event.currentTarget.open)}
        >
          <summary
            data-testid="dynamic-pricing-tiers-summary"
            className="flex cursor-pointer items-center gap-2 text-sm font-medium"
          >
            {t("tiers.title")}
            {tierRows.length > 0 ? (
              <Badge variant="secondary">{t("tiers.count", { count: tierRows.length })}</Badge>
            ) : null}
          </summary>
          <div className="mt-3 space-y-3">
            <p className="text-xs text-muted-foreground">{t("tiers.description")}</p>
            {tierRows.map((row, index) => {
              const fieldError = tierError(index);
              const thresholdLabel = formatTokenCount(row.thresholdTokens);
              return (
                <div
                  key={row.id}
                  ref={fieldError ? errorRef : undefined}
                  className={cn(
                    "space-y-3 rounded-md border border-white/10 p-3",
                    fieldError && "border-red-500/60"
                  )}
                >
                  <div className="flex items-end gap-2">
                    <div className="flex-1 space-y-1">
                      <Label htmlFor={`${row.id}-threshold`} className="text-xs">
                        {t("tiers.threshold")}
                      </Label>
                      <Input
                        id={`${row.id}-threshold`}
                        type="number"
                        min="1"
                        step="1"
                        value={row.thresholdTokens}
                        onChange={(event) =>
                          updateTier(index, {
                            thresholdTokens: event.target.value,
                            badInput: updateBadInput(
                              row.badInput,
                              "threshold",
                              isBadNumberInput(event.target)
                            ),
                          })
                        }
                        placeholder="272000"
                        className={cn(
                          INPUT_CLASS,
                          (fieldError === "thresholdTokens" || fieldError === "duplicate") &&
                            ERROR_CLASS
                        )}
                        disabled={disabled}
                      />
                    </div>
                    <div className="w-40 space-y-1">
                      <Label className="text-xs">{t("tiers.scope")}</Label>
                      <Select
                        value={row.scope}
                        onValueChange={(value) =>
                          updateTier(index, { scope: value as TierFormRow["scope"] })
                        }
                        disabled={disabled}
                      >
                        <SelectTrigger className={INPUT_CLASS}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="request">{t("tiers.scopeRequest")}</SelectItem>
                          <SelectItem value="session">{t("tiers.scopeSession")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("tiers.remove")}
                      onClick={() => onTierRowsChange(tierRows.filter((_, i) => i !== index))}
                      disabled={disabled}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {thresholdLabel ? t("tiers.thresholdHint", { value: thresholdLabel }) : null}
                    {row.scope === "session" ? ` ${t("tiers.scopeSessionHint")}` : null}
                  </p>
                  <div className="grid grid-cols-2 gap-3">
                    {TIER_PRICE_FIELDS.map((field) => (
                      <PriceInput
                        key={field}
                        id={`${row.id}-${field}`}
                        label={t(TIER_PRICE_LABEL_KEY[field])}
                        value={row.prices[field]}
                        placeholder={tierPlaceholder(row, field)}
                        onChange={(value, bad) =>
                          updateTier(index, {
                            prices: { ...row.prices, [field]: value },
                            badInput: updateBadInput(row.badInput, `price.${field}`, bad),
                          })
                        }
                        disabled={disabled}
                        invalid={fieldError === "price" || fieldError === "empty"}
                      />
                    ))}
                  </div>
                  {getTierRawMultipliers(row).length > 0 ? (
                    <div
                      data-testid="tier-raw-multipliers"
                      className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
                    >
                      <span>{t("tiers.storedMultipliers")}</span>
                      {getTierRawMultipliers(row).map(({ field, value }) => {
                        const label = t(TIER_PRICE_LABEL_KEY[field]);
                        return (
                          <Badge key={field} variant="outline" className="gap-1 font-normal">
                            {t("tiers.multiplierChip", { label, value })}
                            <button
                              type="button"
                              className="rounded-sm opacity-70 hover:opacity-100 disabled:opacity-40"
                              aria-label={t("tiers.clearMultiplier", { label })}
                              onClick={() =>
                                onTierRowsChange(
                                  tierRows.map((current, i) =>
                                    i === index ? clearTierRawMultiplier(current, field) : current
                                  )
                                )
                              }
                              disabled={disabled}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </Badge>
                        );
                      })}
                    </div>
                  ) : null}
                  <AutoOpenDetails
                    testId="tier-priority-section"
                    autoOpen={
                      TIER_PRIORITY_FIELDS.some((field) => row.priorityPrices[field].trim()) ||
                      fieldError === "price"
                    }
                    summary={t("tiers.prioritySection")}
                  >
                    <p className="mt-2 text-xs text-muted-foreground">{t("tiers.priorityHint")}</p>
                    <div className="mt-2 grid grid-cols-2 gap-3">
                      {TIER_PRIORITY_FIELDS.map((field) => (
                        <PriceInput
                          key={field}
                          id={`${row.id}-priority-${field}`}
                          label={t(TIER_PRIORITY_LABEL_KEY[field])}
                          value={row.priorityPrices[field]}
                          placeholder={t("tiers.priorityPlaceholder")}
                          onChange={(value, bad) =>
                            updateTier(index, {
                              priorityPrices: { ...row.priorityPrices, [field]: value },
                              badInput: updateBadInput(row.badInput, `priority.${field}`, bad),
                            })
                          }
                          disabled={disabled}
                          invalid={fieldError === "price"}
                        />
                      ))}
                    </div>
                  </AutoOpenDetails>
                  <AutoOpenDetails
                    testId="tier-image-section"
                    autoOpen={
                      TIER_IMAGE_FIELDS.some((field) => row.imagePrices[field].trim()) ||
                      fieldError === "price"
                    }
                    summary={t("tiers.imageSection")}
                  >
                    <p className="mt-2 text-xs text-muted-foreground">{t("tiers.imageHint")}</p>
                    <div className="mt-2 grid grid-cols-2 gap-3">
                      {TIER_IMAGE_FIELDS.map((field) => (
                        <PriceInput
                          key={field}
                          id={`${row.id}-image-${field}`}
                          label={t(TIER_IMAGE_LABEL_KEY[field])}
                          value={row.imagePrices[field]}
                          placeholder={t("tiers.imagePlaceholder")}
                          onChange={(value, bad) =>
                            updateTier(index, {
                              imagePrices: { ...row.imagePrices, [field]: value },
                              badInput: updateBadInput(row.badInput, `image.${field}`, bad),
                            })
                          }
                          disabled={disabled}
                          invalid={fieldError === "price"}
                        />
                      ))}
                    </div>
                  </AutoOpenDetails>
                </div>
              );
            })}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onTierRowsChange([...tierRows, createEmptyTierRow()])}
              disabled={disabled}
            >
              <Plus className="mr-1 h-4 w-4" />
              {t("tiers.add")}
            </Button>
          </div>
        </details>
      ) : null}

      <details
        className="rounded-md border border-white/10 bg-white/[0.02] p-3"
        open={windowsOpen}
        onToggle={(event) => setWindowsOpen(event.currentTarget.open)}
      >
        <summary
          data-testid="dynamic-pricing-windows-summary"
          className="flex cursor-pointer items-center gap-2 text-sm font-medium"
        >
          {t("windows.title")}
          {windowRows.length > 0 ? (
            <Badge variant="secondary">{t("windows.count", { count: windowRows.length })}</Badge>
          ) : null}
        </summary>
        <div className="mt-3 space-y-3">
          <p className="text-xs text-muted-foreground">{t("windows.description")}</p>
          <p className="text-xs text-muted-foreground">{t("windows.perImageNote")}</p>
          {windowRows.map((row, index) => {
            const fieldError = windowError(index);
            const hint = rangeHint(row.start, row.end, t);
            const activeNow = index === activeWindowIndex;
            const daysSelected = new Set(row.days);
            return (
              <div
                key={row.id}
                ref={fieldError ? errorRef : undefined}
                className={cn(
                  "space-y-3 rounded-md border border-white/10 p-3",
                  fieldError && "border-red-500/60"
                )}
              >
                <div className="flex items-center gap-2">
                  <Badge variant="outline">{t("windows.order", { index: index + 1 })}</Badge>
                  {activeNow ? (
                    <Badge className="bg-emerald-600/80 hover:bg-emerald-600/80">
                      {t("windows.activeNow")}
                    </Badge>
                  ) : null}
                  <div className="ml-auto flex items-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("windows.moveUp")}
                      onClick={() => moveWindow(index, -1)}
                      disabled={disabled || index === 0}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("windows.moveDown")}
                      onClick={() => moveWindow(index, 1)}
                      disabled={disabled || index === windowRows.length - 1}
                    >
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={t("windows.remove")}
                      onClick={() => onWindowRowsChange(windowRows.filter((_, i) => i !== index))}
                      disabled={disabled}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor={`${row.id}-label`} className="text-xs">
                      {t("windows.label")}
                    </Label>
                    <Input
                      id={`${row.id}-label`}
                      value={row.label}
                      onChange={(event) => updateWindow(index, { label: event.target.value })}
                      placeholder={t("windows.labelPlaceholder")}
                      className={INPUT_CLASS}
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">{t("windows.timezone")}</Label>
                    <TimezonePicker
                      value={row.timezone}
                      onChange={(timezone) => updateWindow(index, { timezone })}
                      disabled={disabled}
                      invalid={fieldError === "timezone"}
                      t={t}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${row.id}-start`} className="text-xs">
                      {t("windows.start")}
                    </Label>
                    <Input
                      id={`${row.id}-start`}
                      value={row.start}
                      onChange={(event) => updateWindow(index, { start: event.target.value })}
                      placeholder="00:30"
                      inputMode="numeric"
                      className={cn(
                        "font-mono",
                        INPUT_CLASS,
                        fieldError === "start" && ERROR_CLASS
                      )}
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${row.id}-end`} className="text-xs">
                      {t("windows.end")}
                    </Label>
                    <Input
                      id={`${row.id}-end`}
                      value={row.end}
                      onChange={(event) => updateWindow(index, { end: event.target.value })}
                      placeholder="08:30"
                      inputMode="numeric"
                      className={cn("font-mono", INPUT_CLASS, fieldError === "end" && ERROR_CLASS)}
                      disabled={disabled}
                    />
                  </div>
                </div>
                {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor={`${row.id}-effective-from`} className="text-xs">
                      {t("windows.effectiveFrom")}
                    </Label>
                    <Input
                      id={`${row.id}-effective-from`}
                      value={row.effectiveFrom}
                      onChange={(event) =>
                        updateWindow(index, { effectiveFrom: event.target.value })
                      }
                      placeholder={EFFECTIVE_PLACEHOLDER}
                      className={cn(
                        "font-mono text-xs",
                        INPUT_CLASS,
                        (fieldError === "effectiveFrom" || fieldError === "effectiveRange") &&
                          ERROR_CLASS
                      )}
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${row.id}-effective-until`} className="text-xs">
                      {t("windows.effectiveUntil")}
                    </Label>
                    <Input
                      id={`${row.id}-effective-until`}
                      value={row.effectiveUntil}
                      onChange={(event) =>
                        updateWindow(index, { effectiveUntil: event.target.value })
                      }
                      placeholder={EFFECTIVE_PLACEHOLDER}
                      className={cn(
                        "font-mono text-xs",
                        INPUT_CLASS,
                        (fieldError === "effectiveUntil" || fieldError === "effectiveRange") &&
                          ERROR_CLASS
                      )}
                      disabled={disabled}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t("windows.effectiveHint")}</p>

                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Label className="text-xs">{t("windows.days")}</Label>
                    <div className="ml-auto flex gap-1">
                      {(
                        [
                          ["presetAll", ALL_DAYS],
                          ["presetWeekdays", WEEKDAYS],
                          ["presetWeekends", WEEKENDS],
                        ] as const
                      ).map(([key, days]) => (
                        <Button
                          key={key}
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-xs"
                          onClick={() => updateWindow(index, { days: [...days] })}
                          disabled={disabled}
                        >
                          {t(`windows.${key}`)}
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div
                    className={cn(
                      "grid grid-cols-7 gap-1 rounded-md",
                      fieldError === "days" && "ring-1 ring-red-500/70"
                    )}
                  >
                    {ALL_DAYS.map((day) => {
                      const selected = daysSelected.has(day);
                      return (
                        <Button
                          key={day}
                          type="button"
                          variant={selected ? "default" : "outline"}
                          size="sm"
                          aria-pressed={selected}
                          className={cn(
                            "h-8 px-0 text-xs",
                            selected && "bg-[#E25706] hover:bg-[#E25706]/90"
                          )}
                          onClick={() =>
                            updateWindow(index, {
                              days: selected
                                ? row.days.filter((value) => value !== day)
                                : [...row.days, day],
                            })
                          }
                          disabled={disabled}
                        >
                          {t(`windows.dayShort.${day}`)}
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`${row.id}-multiplier`} className="text-xs">
                    {t("windows.multiplier")}
                  </Label>
                  <Input
                    id={`${row.id}-multiplier`}
                    type="number"
                    min="0"
                    step="any"
                    value={row.multiplier}
                    onChange={(event) =>
                      updateWindow(index, {
                        multiplier: event.target.value,
                        badInput: updateBadInput(
                          row.badInput,
                          "multiplier",
                          isBadNumberInput(event.target)
                        ),
                      })
                    }
                    placeholder="1"
                    className={cn(
                      INPUT_CLASS,
                      (fieldError === "multiplier" || fieldError === "empty") && ERROR_CLASS
                    )}
                    disabled={disabled}
                  />
                  <p className="text-xs text-muted-foreground">{t("windows.multiplierHint")}</p>
                </div>

                <AutoOpenDetails
                  testId="window-per-category-section"
                  autoOpen={
                    WINDOW_MULTIPLIER_FIELDS.some((field) => row.multipliers[field].trim()) ||
                    fieldError === "multiplier"
                  }
                  summary={t("windows.perCategory")}
                >
                  <div className="mt-2 grid grid-cols-2 gap-3">
                    {WINDOW_MULTIPLIER_FIELDS.map((field) => (
                      <div key={field} className="space-y-1">
                        <Label htmlFor={`${row.id}-${field}`} className="text-xs">
                          {t(WINDOW_MULTIPLIER_LABEL_KEY[field])}
                        </Label>
                        <Input
                          id={`${row.id}-${field}`}
                          type="number"
                          min="0"
                          step="any"
                          value={row.multipliers[field]}
                          onChange={(event) =>
                            updateWindow(index, {
                              multipliers: { ...row.multipliers, [field]: event.target.value },
                              badInput: updateBadInput(
                                row.badInput,
                                `multipliers.${field}`,
                                isBadNumberInput(event.target)
                              ),
                            })
                          }
                          placeholder={row.multiplier.trim() || "1"}
                          className={cn(INPUT_CLASS, fieldError === "multiplier" && ERROR_CLASS)}
                          disabled={disabled}
                        />
                      </div>
                    ))}
                  </div>
                </AutoOpenDetails>
              </div>
            );
          })}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onWindowRowsChange([...windowRows, createEmptyWindowRow()])}
            disabled={disabled}
          >
            <Plus className="mr-1 h-4 w-4" />
            {t("windows.add")}
          </Button>
        </div>
      </details>
    </div>
  );
}

/** 表单错误 -> 本地化提示文本 */
export function formatDynamicPricingError(error: DynamicPricingFormError, t: Translator): string {
  const index = error.index + 1;
  if (error.kind === "tier") {
    switch (error.field) {
      case "thresholdTokens":
        return t("errors.tierThreshold", { index });
      case "duplicate":
        return t("errors.tierDuplicate", { index });
      case "price":
        return t("errors.tierPrice", { index });
      default:
        return t("errors.tierEmpty", { index });
    }
  }
  switch (error.field) {
    case "start":
      return t("errors.windowStart", { index });
    case "end":
      return t("errors.windowEnd", { index });
    case "timezone":
      return t("errors.windowTimezone", { index });
    case "days":
      return t("errors.windowDays", { index });
    case "multiplier":
      return t("errors.windowMultiplier", { index });
    case "effectiveFrom":
      return t("errors.windowEffectiveFrom", { index });
    case "effectiveUntil":
      return t("errors.windowEffectiveUntil", { index });
    case "effectiveRange":
      return t("errors.windowEffectiveRange", { index });
    default:
      return t("errors.windowEmpty", { index });
  }
}

const SERVER_REASON_KEYS = new Set([
  "not_object",
  "threshold_tokens",
  "scope",
  "price",
  "unresolvable",
  "duplicate_threshold",
  "start",
  "end",
  "label",
  "timezone",
  "days",
  "effective_from",
  "effective_until",
  "effective_range",
  "multiplier",
  "no_base_price",
  "provider_scope_unsupported",
]);

const DYNAMIC_FIELD_PATTERN = "long_context_pricing_tiers|long_context_pricing|time_based_pricing";
// 可选的 "pricing.<providerKey>." 前缀：供应商键可含 "-" "." "@"，取到最后一个已知字段名之前
const LOCATION_PATTERN = new RegExp(
  `^((?:pricing\\..+\\.)?(?:${DYNAMIC_FIELD_PATTERN}))(?:\\[(\\d+)\\]\\.([a-z_0-9]+))?$`
);
const PROVIDER_FIELD_PATTERN = new RegExp(`^pricing\\.(.+)\\.(${DYNAMIC_FIELD_PATTERN})$`);

/** "pricing.<providerKey>.<field>" -> { provider, field }；不带前缀时 provider 为 null */
function splitProviderField(field: string): { provider: string | null; field: string } {
  const match = PROVIDER_FIELD_PATTERN.exec(field);
  return match ? { provider: match[1], field: match[2] } : { provider: null, field };
}

/**
 * "[pricing.<providerKey>.]field[index].reason" 或 "[pricing.<providerKey>.]field" -> 错误参数；
 * 无法识别返回 null
 */
export function parseDynamicPricingErrorLocation(
  location: string
): ServerDynamicPricingErrorParams | null {
  const match = LOCATION_PATTERN.exec(location.trim());
  if (!match) return null;
  return {
    field: match[1],
    index: match[2] !== undefined ? Number(match[2]) : undefined,
    reason: match[3],
  };
}

const FAILED_REASON_PREFIX = "INVALID_DYNAMIC_PRICING:";

/** 批量导入的失败原因（"INVALID_DYNAMIC_PRICING: location"）-> 本地化文本；其他原因原样返回 */
const INVALID_PRICE_PREFIX = "INVALID_PRICE:";

const CPT_CONVERSION_FAILED_PREFIX = "CPT_CONVERSION_FAILED:";
const CPT_CONVERSION_REASONS = new Set([
  "malformed_model",
  "malformed_variant",
  "malformed_charge",
  "malformed_track",
  "malformed_value",
  "conversion_error",
]);

export function formatPriceImportFailedReason(reason: string, t: Translator): string {
  if (reason.startsWith(CPT_CONVERSION_FAILED_PREFIX)) {
    const code = reason.slice(CPT_CONVERSION_FAILED_PREFIX.length).trim();
    if (CPT_CONVERSION_REASONS.has(code)) return t(`errors.conversionFailed.${code}`);
    return code
      ? t("errors.conversionFailed.unknown", { reason: code })
      : t("errors.conversionFailed.conversion_error");
  }
  if (reason.startsWith(INVALID_PRICE_PREFIX)) {
    const field = reason.slice(INVALID_PRICE_PREFIX.length).trim();
    return field ? t("errors.invalidPriceField", { field }) : reason;
  }
  if (!reason.startsWith(FAILED_REASON_PREFIX)) return reason;
  const params = parseDynamicPricingErrorLocation(reason.slice(FAILED_REASON_PREFIX.length));
  return (params && formatServerDynamicPricingError(params, t)) ?? reason;
}

export interface ServerDynamicPricingErrorParams {
  field?: unknown;
  index?: unknown;
  reason?: unknown;
}

/**
 * 服务端动态定价校验错误 -> 本地化提示。`displayIndex` 是界面上的行号（从 0 开始），
 * 由调用方把提交数组中的下标换算回编辑器行。无法识别时返回 null，由调用方回退到原始错误文本。
 */
export function formatServerDynamicPricingError(
  params: ServerDynamicPricingErrorParams,
  t: Translator,
  displayIndex?: number
): string | null {
  const fullField = typeof params.field === "string" ? params.field : null;
  if (!fullField) return null;
  const { provider, field } = splitProviderField(fullField);
  const message = formatFieldError(field, params, t, provider === null ? displayIndex : undefined);
  if (message === null || provider === null) return message;
  return t("errors.serverProvider", { provider, message });
}

function formatFieldError(
  field: string,
  params: ServerDynamicPricingErrorParams,
  t: Translator,
  displayIndex: number | undefined
): string | null {
  const reasonKey = typeof params.reason === "string" ? params.reason : null;
  if (!reasonKey) return t("errors.serverNotArray", { field });
  const reason = SERVER_REASON_KEYS.has(reasonKey)
    ? t(`errors.serverReasons.${reasonKey}`)
    : t("errors.serverReasons.invalidValue", { key: reasonKey });
  const rawIndex = typeof params.index === "number" ? params.index : 0;
  const index = (displayIndex ?? rawIndex) + 1;
  switch (field) {
    case "long_context_pricing":
      return t("errors.serverLegacyTier", { reason });
    case "long_context_pricing_tiers":
      return t("errors.serverTier", { index, reason });
    case "time_based_pricing":
      return t("errors.serverWindow", { index, reason });
    default:
      return null;
  }
}
