/**
 * @vitest-environment happy-dom
 */

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, test } from "vitest";
import { ModelPriceDetailsDialog } from "@/app/[locale]/settings/prices/_components/model-price-details-dialog";
import type { ModelPrice } from "@/types/model-price";
import { loadMessages } from "./test-messages";

function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(node);
  });

  return {
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function flushPromises() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("ModelPriceDetailsDialog", () => {
  test("renders core fields and additional billable/provider fields", async () => {
    const messages = loadMessages();
    const pricingMessages = messages.settings.prices as Record<string, unknown>;
    const actionMessages = pricingMessages.actions as Record<string, string>;
    const detailsMessages = pricingMessages.details as Record<string, string>;
    const now = new Date("2026-01-01T00:00:00.000Z");
    const price: ModelPrice = {
      id: 1,
      modelName: "demo-model",
      priceData: {
        mode: "chat",
        display_name: "Demo Model",
        input_cost_per_request: 0.25,
        input_cost_per_second: 0.5,
        supports_reasoning: true,
        pricing: {
          openai: {
            input_cost_per_token: 0.0000025,
            file_search_cost_per_1k_calls: 2,
          },
        },
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDetailsDialog price={price} />
      </NextIntlClientProvider>
    );

    const trigger = Array.from(document.querySelectorAll("button")).find((element) =>
      element.textContent?.includes(actionMessages.viewDetails)
    );
    expect(trigger).toBeTruthy();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(document.body.textContent).toContain(detailsMessages.coreFieldsTitle);
    expect(document.body.textContent).toContain("input_cost_per_request");
    expect(document.body.textContent).toContain(detailsMessages.additionalBillableTitle);
    expect(document.body.textContent).toContain("pricing.openai.file_search_cost_per_1k_calls");

    unmount();
  });

  test("summarizes tiers and windows, including provider nodes and effective ranges", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const price: ModelPrice = {
      id: 2,
      modelName: "dyn-model",
      priceData: {
        mode: "chat",
        input_cost_per_token: 0.000001,
        long_context_pricing_tiers: [
          {
            threshold_tokens: 200000,
            scope: "session",
            input_multiplier: 2,
            output_cost_per_token_priority: 0.00003,
            input_cost_per_image_token: 0.00001,
          },
        ],
        time_based_pricing: [
          {
            label: "Night",
            timezone: "Asia/Shanghai",
            start: "00:30",
            end: "08:30",
            days: [1, 2, 3, 4, 5],
            multiplier: 0.5,
            output_multiplier: 0.25,
            effective_until: "2027-06-01T00:00:00+08:00",
          },
        ],
        pricing: {
          alibaba: {
            long_context_pricing_tiers: [
              { threshold_tokens: 128000, input_cost_per_token: 0.000004 },
            ],
          },
        },
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDetailsDialog price={price} />
      </NextIntlClientProvider>
    );
    const trigger = Array.from(document.querySelectorAll("button")).find((element) =>
      element.textContent?.includes(
        ((messages.settings.prices as Record<string, unknown>).actions as Record<string, string>)
          .viewDetails
      )
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    const text = document.body.textContent ?? "";
    expect(text).toContain("Dynamic pricing");
    expect(text).toContain("Above 200K tokens");
    expect(text).toContain("Sticky for session");
    expect(text).toContain("Input x2");
    expect(text).toContain("Output (priority) $30/M");
    expect(text).toContain("Image input $10/M");
    expect(text).toContain("00:30-08:30 Asia/Shanghai / Weekdays / x0.5");
    expect(text).toContain("Output x0.25");
    expect(text).toContain("Effective (no limit) to 2027-06-01T00:00:00+08:00");
    // 供应商节点的阶梯同样以摘要展示，而不是原始 JSON
    expect(text).toContain("alibaba");
    expect(text).toContain("Above 128K tokens");
    expect(text).toContain("Input $4/M");
    expect(text).not.toContain("pricing.alibaba.long_context_pricing_tiers");
    // 手动价格不会应用供应商节点内的规则，需明确标注
    expect(
      document.querySelector('[data-testid="provider-dynamic-pricing-not-applied"]')?.textContent
    ).toBe(
      "Not applied: manual prices never use tier or time-window rules inside a provider entry."
    );

    unmount();
  });

  test("does not mark provider-node rules as not applied for cloud prices", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const price: ModelPrice = {
      id: 3,
      modelName: "cloud-model",
      priceData: {
        mode: "chat",
        input_cost_per_token: 0.000001,
        pricing: {
          alibaba: {
            input_cost_per_token: 0.000002,
            long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 2 }],
          },
        },
      },
      source: "litellm",
      createdAt: now,
      updatedAt: now,
    };
    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDetailsDialog price={price} />
      </NextIntlClientProvider>
    );
    const trigger = Array.from(document.querySelectorAll("button")).find((element) =>
      element.textContent?.includes(
        ((messages.settings.prices as Record<string, unknown>).actions as Record<string, string>)
          .viewDetails
      )
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });
    expect(document.body.textContent).toContain("Above 128K tokens");
    expect(
      document.querySelector('[data-testid="provider-dynamic-pricing-not-applied"]')
    ).toBeNull();
    unmount();
  });

  test("shows both an explicit tier price and a multiplier set alongside it", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const price: ModelPrice = {
      id: 4,
      modelName: "both-model",
      priceData: {
        mode: "chat",
        input_cost_per_token: 0.000001,
        long_context_pricing_tiers: [
          { threshold_tokens: 200000, input_cost_per_token: 0.000003, input_multiplier: 2 },
        ],
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };
    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDetailsDialog price={price} />
      </NextIntlClientProvider>
    );
    const trigger = Array.from(document.querySelectorAll("button")).find((element) =>
      element.textContent?.includes(
        ((messages.settings.prices as Record<string, unknown>).actions as Record<string, string>)
          .viewDetails
      )
    );
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });
    const inputLabel = (
      (
        (messages.settings.prices as Record<string, unknown>).dynamicPricing as Record<
          string,
          Record<string, string>
        >
      ).tiers as Record<string, string>
    ).priceInput;
    expect(document.body.textContent).toContain(`${inputLabel} $3/M / ${inputLabel} x2`);
    unmount();
  });
});
