/**
 * @vitest-environment happy-dom
 */

import { NextIntlClientProvider } from "next-intl";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DynamicPricingEditor,
  findActiveWindowIndex,
  formatDynamicPricingError,
  formatPriceImportFailedReason,
  formatServerDynamicPricingError,
  parseDynamicPricingErrorLocation,
} from "@/app/[locale]/settings/prices/_components/dynamic-pricing-editor";
import {
  createEmptyWindowRow,
  type DynamicPricingFormError,
  type TierFormRow,
  tierRowsFromPriceData,
  type WindowFormRow,
  windowRowsFromPriceData,
} from "@/lib/utils/dynamic-pricing-form";
import type { ModelPriceData } from "@/types/model-price";
import { loadMessages } from "./test-messages";

const messages = loadMessages();
const BASE_PRICES = {
  input: "1",
  output: "4",
  cacheRead: "0.1",
  cacheWrite5m: "",
  cacheWrite1h: "",
};

type Snapshot = { tiers: TierFormRow[]; windows: WindowFormRow[] };

function Harness({
  priceData,
  error = null,
  showTiers = true,
  flatPriceData = null,
  onChange,
}: {
  priceData: ModelPriceData;
  error?: DynamicPricingFormError | null;
  showTiers?: boolean;
  flatPriceData?: Record<string, unknown> | null;
  onChange: (snapshot: Snapshot) => void;
}) {
  const [tiers, setTiers] = useState(() => tierRowsFromPriceData(priceData));
  const [windows, setWindows] = useState(() => windowRowsFromPriceData(priceData));
  return (
    <DynamicPricingEditor
      tierRows={tiers}
      onTierRowsChange={(rows) => {
        setTiers(rows);
        onChange({ tiers: rows, windows });
      }}
      windowRows={windows}
      onWindowRowsChange={(rows) => {
        setWindows(rows);
        onChange({ tiers, windows: rows });
      }}
      basePrices={BASE_PRICES}
      showTiers={showTiers}
      flatPriceData={flatPriceData}
      error={error}
    />
  );
}

function render(props: Omit<Parameters<typeof Harness>[0], "onChange">) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const latest: { value: Snapshot | null } = { value: null };
  const renderWith = (next: typeof props) =>
    act(() => {
      root.render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <Harness {...next} onChange={(snapshot) => (latest.value = snapshot)} />
        </NextIntlClientProvider>
      );
    });
  renderWith(props);
  return {
    container,
    latest,
    rerender: renderWith,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function click(element: Element | null | undefined) {
  act(() => {
    element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function buttonByText(container: HTMLElement, text: string, scope?: Element): HTMLButtonElement {
  const root = scope ?? container;
  const found = Array.from(root.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}

function windowCards(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('input[id$="-label"]')).map(
    (input) => input.closest("div.space-y-3.rounded-md") as HTMLElement
  );
}

const TWO_WINDOWS: ModelPriceData = {
  time_based_pricing: [
    { label: "first", start: "00:00", end: "02:00", multiplier: 0.5 },
    { label: "second", start: "00:00", end: "00:00", multiplier: 0.9 },
  ],
};

describe("DynamicPricingEditor", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("adds and removes tiers and windows", () => {
    const view = render({ priceData: {} });
    click(buttonByText(view.container, "Add tier"));
    expect(view.latest.value?.tiers).toHaveLength(1);
    click(buttonByText(view.container, "Add window"));
    expect(view.latest.value?.windows).toHaveLength(1);

    click(view.container.querySelector('button[aria-label="Remove tier"]'));
    expect(view.latest.value?.tiers).toHaveLength(0);
    click(view.container.querySelector('button[aria-label="Remove window"]'));
    expect(view.latest.value?.windows).toHaveLength(0);
    view.unmount();
  });

  test("reorders windows and keeps the first/last move buttons disabled", () => {
    const view = render({ priceData: TWO_WINDOWS });
    const [firstCard, secondCard] = windowCards(view.container);
    expect(
      (firstCard.querySelector('button[aria-label="Move up"]') as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (secondCard.querySelector('button[aria-label="Move down"]') as HTMLButtonElement).disabled
    ).toBe(true);

    click(firstCard.querySelector('button[aria-label="Move down"]'));
    expect(view.latest.value?.windows.map((row) => row.label)).toEqual(["second", "first"]);
    click(windowCards(view.container)[1].querySelector('button[aria-label="Move up"]'));
    expect(view.latest.value?.windows.map((row) => row.label)).toEqual(["first", "second"]);
    view.unmount();
  });

  test("day presets and toggles update the selected days", () => {
    const view = render({
      priceData: { time_based_pricing: [{ start: "00:00", end: "01:00", multiplier: 1 }] },
    });
    const [card] = windowCards(view.container);
    click(buttonByText(view.container, "Weekends", card));
    expect(view.latest.value?.windows[0].days).toEqual([6, 7]);
    click(buttonByText(view.container, "Mon", card));
    expect(view.latest.value?.windows[0].days).toEqual([6, 7, 1]);
    click(buttonByText(view.container, "Sat", card));
    expect(view.latest.value?.windows[0].days).toEqual([7, 1]);
    click(buttonByText(view.container, "Weekdays", card));
    expect(view.latest.value?.windows[0].days).toEqual([1, 2, 3, 4, 5]);
    click(buttonByText(view.container, "Every day", card));
    expect(view.latest.value?.windows[0].days).toEqual([1, 2, 3, 4, 5, 6, 7]);
    view.unmount();
  });

  test("edits window text fields, including the effective range", () => {
    const view = render({ priceData: TWO_WINDOWS });
    const [card] = windowCards(view.container);
    const field = (suffix: string) =>
      card.querySelector(`input[id$="-${suffix}"]`) as HTMLInputElement;
    act(() => setInputValue(field("label"), "Night"));
    act(() => setInputValue(field("start"), "22:00"));
    act(() => setInputValue(field("end"), "06:00"));
    act(() => setInputValue(field("effective-from"), "2027-01-01T00:00:00+08:00"));
    act(() => setInputValue(field("effective-until"), "2027-02-01T00:00:00+08:00"));
    act(() => setInputValue(field("multiplier"), "0.25"));
    act(() => setInputValue(field("output"), "0.1"));
    const row = view.latest.value?.windows[0];
    expect(row).toMatchObject({
      label: "Night",
      start: "22:00",
      end: "06:00",
      effectiveFrom: "2027-01-01T00:00:00+08:00",
      effectiveUntil: "2027-02-01T00:00:00+08:00",
      multiplier: "0.25",
    });
    expect(row?.multipliers.output).toBe("0.1");
    expect(card.textContent).toContain("Crosses midnight");
    view.unmount();
  });

  test("edits tier fields and shows inherited cache prices", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [{ threshold_tokens: 200000, input_multiplier: 2 }],
      },
    });
    const threshold = view.container.querySelector('input[id$="-threshold"]') as HTMLInputElement;
    const cacheRead = view.container.querySelector('input[id$="-cacheRead"]') as HTMLInputElement;
    expect(cacheRead.placeholder).toBe("Base x2 = 0.2");
    // 未开启 prompt caching 也能编辑阶梯缓存价
    expect(cacheRead.disabled).toBe(false);
    expect(view.container.textContent).toContain("200K");

    act(() => setInputValue(threshold, "272000"));
    const input = view.container.querySelector('input[id$="-input"]') as HTMLInputElement;
    act(() => setInputValue(input, "3"));
    expect(view.latest.value?.tiers[0].thresholdTokens).toBe("272000");
    expect(
      (view.container.querySelector('input[id$="-cacheRead"]') as HTMLInputElement).placeholder
    ).toBe("Base x3 = 0.3");
    expect(
      (view.container.querySelector('input[id$="-output"]') as HTMLInputElement).placeholder
    ).toBe("Base 4");
    view.unmount();
  });

  test("shows the active badge only on the first window that bills now, and refreshes", () => {
    vi.useFakeTimers({
      now: new Date("2026-12-28T01:00:00Z"),
      toFake: ["Date", "setInterval", "clearInterval"],
    });
    const view = render({
      priceData: {
        time_based_pricing: [
          { label: "no multiplier", start: "00:00", end: "00:00" },
          ...(TWO_WINDOWS.time_based_pricing ?? []),
        ],
      },
    });
    const badges = () =>
      windowCards(view.container).map((card) => card.textContent?.includes("Active now"));
    expect(badges()).toEqual([false, true, false]);

    act(() => {
      vi.setSystemTime(new Date("2026-12-28T02:00:10Z"));
      vi.advanceTimersByTime(30_000);
    });
    expect(badges()).toEqual([false, false, true]);
    view.unmount();
  });

  test("highlights the failing card and scrolls to it", () => {
    const view = render({
      priceData: TWO_WINDOWS,
      error: { kind: "window", index: 1, field: "start" },
    });
    const [, second] = windowCards(view.container);
    const start = second.querySelector('input[id$="-start"]') as HTMLInputElement;
    expect(start.className).toContain("border-red-500");
    expect(second.className).toContain("border-red-500");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    view.unmount();
  });

  test("keeps a section collapsed after the user closes it", () => {
    const view = render({ priceData: TWO_WINDOWS });
    const details = view.container
      .querySelector('[data-testid="dynamic-pricing-windows-summary"]')
      ?.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(true);
    act(() => {
      details.open = false;
      details.dispatchEvent(new Event("toggle"));
    });
    click(buttonByText(view.container, "Add tier"));
    expect(details.open).toBe(false);
    view.unmount();
  });

  test("clears a stored tier multiplier from its chip", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [
          { threshold_tokens: 200000, input_multiplier: 2, output_multiplier: 3 },
        ],
      },
    });
    const chips = view.container.querySelector('[data-testid="tier-raw-multipliers"]');
    expect(chips?.textContent).toContain("Input x2");
    expect(chips?.textContent).toContain("Output x3");
    click(view.container.querySelector('button[aria-label="Clear the Input multiplier"]'));
    expect(view.latest.value?.tiers[0].raw.input_multiplier).toBeUndefined();
    expect(view.latest.value?.tiers[0].raw.output_multiplier).toBe(3);
    expect(
      view.container.querySelector('[data-testid="tier-raw-multipliers"]')?.textContent
    ).not.toContain("Input x2");
    view.unmount();
  });

  test("edits priority prices in the collapsed priority section", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [
          { threshold_tokens: 200000, output_cost_per_token_priority: 0.00003 },
        ],
      },
    });
    const output = view.container.querySelector(
      'input[id$="-priority-output"]'
    ) as HTMLInputElement;
    expect(output.value).toBe("30");
    expect((output.closest("details") as HTMLDetailsElement).open).toBe(true);
    act(() =>
      setInputValue(
        view.container.querySelector('input[id$="-priority-input"]') as HTMLInputElement,
        "7"
      )
    );
    expect(view.latest.value?.tiers[0].priorityPrices).toEqual({
      input: "7",
      output: "30",
      cacheRead: "",
    });
    view.unmount();
  });

  test("previews 1h cache from the serialized row after an explicit 5m price", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [
          { threshold_tokens: 1000, cache_creation_input_multiplier: 3 },
        ],
      },
    });
    const field = (suffix: string) =>
      view.container.querySelector(`input[id$="-${suffix}"]`) as HTMLInputElement;
    // BASE_PRICES 没有 1h 基础价，按输入价 x2 推算为 2
    expect(field("cacheWrite1h").placeholder).toBe("Base x3 = 6");
    act(() => setInputValue(field("cacheWrite5m"), "4"));
    expect(field("cacheWrite1h").placeholder).toBe("Base 2");
    expect(view.container.querySelector('[data-testid="tier-raw-multipliers"]')).toBeNull();
    view.unmount();
  });

  test("notes that per-image prices are not affected by time windows", () => {
    const view = render({ priceData: {} });
    expect(view.container.textContent).toContain(
      "Per-image prices are not affected by time windows."
    );
    view.unmount();
  });

  test("keeps the priority section open after clearing the last priority price", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [
          {
            threshold_tokens: 200000,
            input_multiplier: 2,
            output_cost_per_token_priority: 0.00003,
          },
        ],
      },
    });
    const section = view.container.querySelector(
      '[data-testid="tier-priority-section"]'
    ) as HTMLDetailsElement;
    expect(section.open).toBe(true);
    act(() =>
      setInputValue(
        view.container.querySelector('input[id$="-priority-output"]') as HTMLInputElement,
        ""
      )
    );
    expect(view.latest.value?.tiers[0].priorityPrices.output).toBe("");
    expect(
      (view.container.querySelector('[data-testid="tier-priority-section"]') as HTMLDetailsElement)
        .open
    ).toBe(true);
    view.unmount();
  });

  test("opens per-category multipliers for existing values and on a multiplier error", () => {
    const view = render({
      priceData: {
        time_based_pricing: [
          { start: "00:00", end: "01:00", multiplier: 0.5 },
          { start: "02:00", end: "03:00", output_multiplier: 0.25 },
        ],
      },
    });
    const sections = () =>
      Array.from(
        view.container.querySelectorAll('[data-testid="window-per-category-section"]')
      ) as HTMLDetailsElement[];
    expect(sections().map((section) => section.open)).toEqual([false, true]);
    view.rerender({
      priceData: {
        time_based_pricing: [
          { start: "00:00", end: "01:00", multiplier: 0.5 },
          { start: "02:00", end: "03:00", output_multiplier: 0.25 },
        ],
      },
      error: { kind: "window", index: 0, field: "multiplier" },
    });
    expect(sections().map((section) => section.open)).toEqual([true, true]);
    view.unmount();
  });

  test("edits image-token prices in the tier row", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [
          { threshold_tokens: 200000, input_cost_per_image_token: 0.00001 },
        ],
      },
    });
    const section = view.container.querySelector(
      '[data-testid="tier-image-section"]'
    ) as HTMLDetailsElement;
    expect(section.open).toBe(true);
    const input = view.container.querySelector('input[id$="-image-input"]') as HTMLInputElement;
    expect(input.value).toBe("10");
    act(() =>
      setInputValue(
        view.container.querySelector('input[id$="-image-output"]') as HTMLInputElement,
        "40"
      )
    );
    expect(view.latest.value?.tiers[0].imagePrices).toEqual({ input: "10", output: "40" });
    view.unmount();
  });

  test("previews same-threshold legacy flat prices for unspecified categories", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000002 }],
      },
      flatPriceData: { output_cost_per_token_above_200k_tokens: 0.000008 },
    });
    expect(
      (view.container.querySelector('input[id$="-output"]') as HTMLInputElement).placeholder
    ).toBe("Long-context 8");
    view.unmount();
  });

  test("records unparseable number inputs per field and clears them on valid input", () => {
    const view = render({
      priceData: {
        long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000002 }],
        time_based_pricing: [{ timezone: "UTC", start: "00:00", end: "08:00", multiplier: 0.5 }],
      },
    });
    const markBad = (input: HTMLInputElement, bad: boolean) =>
      Object.defineProperty(input, "validity", { configurable: true, value: { badInput: bad } });
    const tierInput = view.container.querySelector('input[id$="-input"]') as HTMLInputElement;
    markBad(tierInput, true);
    act(() => setInputValue(tierInput, ""));
    expect(view.latest.value?.tiers[0].badInput).toEqual(["price.input"]);
    const threshold = view.container.querySelector('input[id$="-threshold"]') as HTMLInputElement;
    markBad(threshold, true);
    act(() => setInputValue(threshold, ""));
    expect(view.latest.value?.tiers[0].badInput).toEqual(["price.input", "threshold"]);
    markBad(tierInput, false);
    markBad(threshold, false);
    act(() => setInputValue(tierInput, "3"));
    act(() => setInputValue(threshold, "200000"));
    expect(view.latest.value?.tiers[0].badInput).toBeUndefined();

    const multiplier = view.container.querySelector(
      'input[id^="window-"][id$="-multiplier"]'
    ) as HTMLInputElement;
    markBad(multiplier, true);
    act(() => setInputValue(multiplier, ""));
    expect(view.latest.value?.windows[0].badInput).toEqual(["multiplier"]);
    view.unmount();
  });

  test("previews a flat 1h cache price when only the 1h cache base is set", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const rows = tierRowsFromPriceData({
      long_context_pricing_tiers: [{ threshold_tokens: 200000, output_cost_per_token: 0.000009 }],
    });
    act(() => {
      root.render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <DynamicPricingEditor
            tierRows={rows}
            onTierRowsChange={() => {}}
            windowRows={[]}
            onWindowRowsChange={() => {}}
            basePrices={{ ...BASE_PRICES, cacheWrite5m: "", cacheWrite1h: "2" }}
            showTiers
            flatPriceData={{
              cache_creation_input_token_cost_above_1hr_above_200k_tokens: 0.000005,
            }}
            error={null}
          />
        </NextIntlClientProvider>
      );
    });
    expect(
      (container.querySelector('input[id$="-cacheWrite1h"]') as HTMLInputElement).placeholder
    ).toBe("Long-context 5");
    act(() => root.unmount());
    container.remove();
  });

  test("hides the tier section when tiers are not shown", () => {
    const view = render({ priceData: TWO_WINDOWS, showTiers: false });
    expect(
      view.container.querySelector('[data-testid="dynamic-pricing-tiers-summary"]')
    ).toBeNull();
    view.unmount();
  });
});

describe("findActiveWindowIndex", () => {
  test("respects the effective range and skips rows without a multiplier", () => {
    const now = new Date("2026-12-28T01:00:00Z");
    const expired = {
      ...createEmptyWindowRow(),
      timezone: "UTC",
      start: "00:00",
      end: "00:00",
      multiplier: "0.5",
      effectiveUntil: "2026-01-01T00:00:00Z",
    };
    const empty = { ...createEmptyWindowRow(), timezone: "UTC", start: "00:00", end: "00:00" };
    const live = { ...empty, multipliers: { ...empty.multipliers, input: "0.5" } };
    expect(findActiveWindowIndex([expired, empty, live], now)).toBe(2);
    expect(findActiveWindowIndex([{ ...live, start: "bad" }], now)).toBe(-1);
  });
});

describe("error formatting", () => {
  const t = ((key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key) as never;

  test("formats every client error field", () => {
    const tierFields = ["thresholdTokens", "duplicate", "price", "empty"] as const;
    for (const field of tierFields) {
      expect(formatDynamicPricingError({ kind: "tier", index: 0, field }, t)).toContain(
        "errors.tier"
      );
    }
    const windowFields = [
      ["start", "errors.windowStart"],
      ["end", "errors.windowEnd"],
      ["timezone", "errors.windowTimezone"],
      ["days", "errors.windowDays"],
      ["multiplier", "errors.windowMultiplier"],
      ["effectiveFrom", "errors.windowEffectiveFrom"],
      ["effectiveUntil", "errors.windowEffectiveUntil"],
      ["effectiveRange", "errors.windowEffectiveRange"],
      ["empty", "errors.windowEmpty"],
    ] as const;
    for (const [field, key] of windowFields) {
      expect(formatDynamicPricingError({ kind: "window", index: 2, field }, t)).toBe(
        `${key} {"index":3}`
      );
    }
  });

  test("formats server errors by field and reason", () => {
    expect(
      formatServerDynamicPricingError(
        { field: "long_context_pricing_tiers", index: 0, reason: "unresolvable" },
        t,
        2
      )
    ).toBe('errors.serverTier {"index":3,"reason":"errors.serverReasons.unresolvable"}');
    expect(
      formatServerDynamicPricingError(
        { field: "time_based_pricing", index: 1, reason: "output_multiplier" },
        t
      )
    ).toBe(
      'errors.serverWindow {"index":2,"reason":"errors.serverReasons.invalidValue {\\"key\\":\\"output_multiplier\\"}"}'
    );
    expect(
      formatServerDynamicPricingError(
        { field: "long_context_pricing", index: 0, reason: "scope" },
        t
      )
    ).toBe('errors.serverLegacyTier {"reason":"errors.serverReasons.scope"}');
    expect(formatServerDynamicPricingError({ field: "time_based_pricing" }, t)).toBe(
      'errors.serverNotArray {"field":"time_based_pricing"}'
    );
    expect(formatServerDynamicPricingError({ field: "other", reason: "x" }, t)).toBeNull();
    expect(formatServerDynamicPricingError({}, t)).toBeNull();
  });

  test("formats every reason the validator can emit", () => {
    const reasons = [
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
    ];
    for (const reason of reasons) {
      expect(
        formatServerDynamicPricingError({ field: "time_based_pricing", index: 0, reason }, t)
      ).toContain(`errors.serverReasons.${reason}`);
    }
    const serverReasons = (
      (messages.settings.prices as Record<string, unknown>).dynamicPricing as {
        errors: { serverReasons: Record<string, string> };
      }
    ).errors.serverReasons;
    for (const reason of [...reasons, "invalidValue"]) {
      expect(serverReasons[reason]).toBeTruthy();
    }
  });

  test("parses error locations and import failure reasons", () => {
    expect(parseDynamicPricingErrorLocation("time_based_pricing[2].no_base_price")).toEqual({
      field: "time_based_pricing",
      index: 2,
      reason: "no_base_price",
    });
    expect(parseDynamicPricingErrorLocation("long_context_pricing_tiers")).toEqual({
      field: "long_context_pricing_tiers",
      index: undefined,
      reason: undefined,
    });
    expect(parseDynamicPricingErrorLocation("not a location")).toBeNull();
    expect(
      formatPriceImportFailedReason("INVALID_DYNAMIC_PRICING: time_based_pricing[0].start", t)
    ).toBe('errors.serverWindow {"index":1,"reason":"errors.serverReasons.start"}');
    expect(formatPriceImportFailedReason("INVALID_DYNAMIC_PRICING: ???", t)).toBe(
      "INVALID_DYNAMIC_PRICING: ???"
    );
    expect(formatPriceImportFailedReason("missing mode", t)).toBe("missing mode");
  });

  test("parses and formats provider-scoped error locations", () => {
    expect(
      parseDynamicPricingErrorLocation("pricing.google-vertex.time_based_pricing[0].start")
    ).toEqual({
      field: "pricing.google-vertex.time_based_pricing",
      index: 0,
      reason: "start",
    });
    // 供应商键可含 "." 与 "@"，取到最后一个已知字段名之前
    expect(
      parseDynamicPricingErrorLocation(
        "pricing.vertex.ai@eu.long_context_pricing.long_context_pricing_tiers[2].price"
      )
    ).toEqual({
      field: "pricing.vertex.ai@eu.long_context_pricing.long_context_pricing_tiers",
      index: 2,
      reason: "price",
    });
    expect(parseDynamicPricingErrorLocation("pricing.x.time_based_pricing")).toEqual({
      field: "pricing.x.time_based_pricing",
      index: undefined,
      reason: undefined,
    });
    expect(parseDynamicPricingErrorLocation("pricing.x.other_field[0].start")).toBeNull();

    expect(
      formatServerDynamicPricingError(
        { field: "pricing.google-vertex.time_based_pricing", index: 0, reason: "start" },
        t,
        5
      )
    ).toBe(
      'errors.serverProvider {"provider":"google-vertex","message":"errors.serverWindow {\\"index\\":1,\\"reason\\":\\"errors.serverReasons.start\\"}"}'
    );
    expect(
      formatServerDynamicPricingError({ field: "pricing.a.b@c.long_context_pricing_tiers" }, t)
    ).toBe(
      'errors.serverProvider {"provider":"a.b@c","message":"errors.serverNotArray {\\"field\\":\\"long_context_pricing_tiers\\"}"}'
    );
    expect(
      formatServerDynamicPricingError({ field: "pricing.x.other", reason: "start" }, t)
    ).toBeNull();
  });

  test("formats INVALID_PRICE import failures", () => {
    expect(formatPriceImportFailedReason("INVALID_PRICE: input_cost_per_token", t)).toBe(
      'errors.invalidPriceField {"field":"input_cost_per_token"}'
    );
    expect(formatPriceImportFailedReason("INVALID_PRICE: ", t)).toBe("INVALID_PRICE: ");
  });

  test("localizes CPT conversion failures, with a fallback for unknown reasons", () => {
    for (const code of [
      "malformed_model",
      "malformed_variant",
      "malformed_charge",
      "malformed_track",
      "malformed_value",
      "conversion_error",
    ]) {
      expect(formatPriceImportFailedReason(`CPT_CONVERSION_FAILED: ${code}`, t)).toBe(
        `errors.conversionFailed.${code}`
      );
    }
    expect(formatPriceImportFailedReason("CPT_CONVERSION_FAILED: something_new", t)).toBe(
      'errors.conversionFailed.unknown {"reason":"something_new"}'
    );
    expect(formatPriceImportFailedReason("CPT_CONVERSION_FAILED:", t)).toBe(
      "errors.conversionFailed.conversion_error"
    );
  });

  test("every CPT conversion reason has a message in every locale", () => {
    for (const locale of ["en", "zh-CN", "zh-TW", "ja", "ru"]) {
      const all = loadMessages(locale) as {
        settings: { prices: { dynamicPricing: { errors: Record<string, unknown> } } };
      };
      const conversion = all.settings.prices.dynamicPricing.errors.conversionFailed as Record<
        string,
        string
      >;
      expect(Object.keys(conversion).sort()).toEqual(
        [
          "conversion_error",
          "malformed_charge",
          "malformed_model",
          "malformed_track",
          "malformed_value",
          "malformed_variant",
          "unknown",
        ].sort()
      );
      expect(conversion.unknown).toContain("{reason}");
    }
  });
});
