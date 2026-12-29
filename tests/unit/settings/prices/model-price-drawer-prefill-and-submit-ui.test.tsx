/**
 * @vitest-environment happy-dom
 */

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ModelPriceDrawer } from "@/app/[locale]/settings/prices/_components/model-price-drawer";
import type { ModelPrice } from "@/types/model-price";
import { loadMessages } from "./test-messages";

const modelPricesActionMocks = vi.hoisted(() => ({
  upsertSingleModelPrice: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("@/actions/model-prices", () => modelPricesActionMocks);

const sonnerMocks = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock("sonner", () => sonnerMocks);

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

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function setReactInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = Object.getPrototypeOf(input) as HTMLInputElement | HTMLTextAreaElement;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("ModelPriceDrawer: 预填充与提交", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("create 模式应支持搜索现有模型并预填充字段", async () => {
    vi.useFakeTimers();
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;

    const now = new Date("2026-01-01T00:00:00.000Z");
    const prefillModel: ModelPrice = {
      id: 100,
      modelName: "openai/gpt-test",
      priceData: {
        mode: "chat",
        display_name: "GPT Test",
        litellm_provider: "openai",
        supports_prompt_caching: true,
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_request: 0.005,
        cache_read_input_token_cost: 0.0000001,
        cache_creation_input_token_cost: 0.00000125,
        cache_creation_input_token_cost_above_1hr: 0.000002,
      },
      source: "litellm",
      createdAt: now,
      updatedAt: now,
    };

    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({
        ok: true,
        data: { data: [prefillModel], total: 1, page: 1, pageSize: 10, totalPages: 1 },
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="create" defaultOpen />
      </NextIntlClientProvider>
    );

    const searchInput = document.getElementById("prefill-search") as HTMLInputElement | null;
    expect(searchInput).toBeTruthy();

    await act(async () => {
      setReactInputValue(searchInput!, "gpt");
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    await act(async () => {
      await flushMicrotasks();
    });

    expect(fetchMock).toHaveBeenCalled();
    expect(document.body.textContent).toContain("openai/gpt-test");

    const resultItem = Array.from(document.querySelectorAll('[data-slot="command-item"]')).find(
      (el) => el.textContent?.includes("openai/gpt-test")
    );
    expect(resultItem).toBeTruthy();

    await act(async () => {
      resultItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushMicrotasks();
    });

    const modelIdInput = document.getElementById("modelName") as HTMLInputElement | null;
    const displayNameInput = document.getElementById("displayName") as HTMLInputElement | null;
    const providerInput = document.getElementById("provider") as HTMLInputElement | null;

    expect(modelIdInput?.value).toBe("openai/gpt-test");
    expect(displayNameInput?.value).toBe("GPT Test");
    expect(providerInput?.value).toBe("openai");

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("预填充搜索应防抖：快速输入只触发一次请求", async () => {
    vi.useFakeTimers();
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;

    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({
        ok: true,
        data: { data: [], total: 0, page: 1, pageSize: 10, totalPages: 0 },
      }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="create" defaultOpen />
      </NextIntlClientProvider>
    );

    const searchInput = document.getElementById("prefill-search") as HTMLInputElement | null;
    expect(searchInput).toBeTruthy();

    await act(async () => {
      setReactInputValue(searchInput!, "g");
      setReactInputValue(searchInput!, "gp");
      setReactInputValue(searchInput!, "gpt");
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
    });

    await act(async () => {
      await flushMicrotasks();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("search=gpt");

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("提交时应正确换算 $/M 到每 token，并透传按次与缓存价格字段", async () => {
    const messages = loadMessages();
    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="create" defaultOpen />
      </NextIntlClientProvider>
    );

    await act(async () => {
      await flushPromises();
    });

    const modelIdInput = document.getElementById("modelName") as HTMLInputElement | null;
    const displayNameInput = document.getElementById("displayName") as HTMLInputElement | null;
    const providerInput = document.getElementById("provider") as HTMLInputElement | null;
    const requestPriceInput = document.getElementById(
      "inputPricePerRequest"
    ) as HTMLInputElement | null;
    const inputPrice = document.getElementById("inputPrice") as HTMLInputElement | null;
    const outputPrice = document.getElementById("outputPrice") as HTMLInputElement | null;

    expect(modelIdInput).toBeTruthy();
    expect(displayNameInput).toBeTruthy();
    expect(providerInput).toBeTruthy();
    expect(requestPriceInput).toBeTruthy();
    expect(inputPrice).toBeTruthy();
    expect(outputPrice).toBeTruthy();

    await act(async () => {
      setReactInputValue(modelIdInput!, "custom/model-1");
      setReactInputValue(displayNameInput!, "Custom Model 1");
      setReactInputValue(providerInput!, "openai");

      setReactInputValue(requestPriceInput!, "0.005");

      setReactInputValue(inputPrice!, "2");

      setReactInputValue(outputPrice!, "4");
    });

    const cachingSwitch = document.querySelector(
      'button[aria-label="Prompt caching"]'
    ) as HTMLButtonElement | null;
    expect(cachingSwitch).toBeTruthy();

    await act(async () => {
      cachingSwitch?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
    });

    const cacheRead = document.getElementById("cacheReadPrice") as HTMLInputElement | null;
    const cacheCreate5m = document.getElementById(
      "cacheCreation5mPrice"
    ) as HTMLInputElement | null;
    const cacheCreate1h = document.getElementById(
      "cacheCreation1hPrice"
    ) as HTMLInputElement | null;

    expect(cacheRead).toBeTruthy();
    expect(cacheCreate5m).toBeTruthy();
    expect(cacheCreate1h).toBeTruthy();

    await act(async () => {
      setReactInputValue(cacheRead!, "0.2");
      setReactInputValue(cacheCreate5m!, "2.5");
      setReactInputValue(cacheCreate1h!, "4");
    });

    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    expect(submit).toBeTruthy();

    await act(async () => {
      await flushPromises();
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;

    expect(payload.modelName).toBe("custom/model-1");
    expect(payload.displayName).toBe("Custom Model 1");
    expect(payload.litellmProvider).toBe("openai");
    expect(payload.mode).toBe("chat");

    // $/M -> 每 token
    expect(payload.inputCostPerToken).toBeCloseTo(0.000002);
    expect(payload.outputCostPerToken).toBeCloseTo(0.000004);

    // 按次价格不换算
    expect(payload.inputCostPerRequest).toBeCloseTo(0.005);

    // 缓存价格 $/M -> 每 token
    expect(payload.cacheReadInputTokenCost).toBeCloseTo(0.0000002);
    expect(payload.cacheCreationInputTokenCost).toBeCloseTo(0.0000025);
    expect(payload.cacheCreationInputTokenCostAbove1hr).toBeCloseTo(0.000004);

    unmount();
  });

  test("编辑时应预填额外 JSON 字段，并在提交时透传", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const initialData: ModelPrice = {
      id: 2,
      modelName: "advanced-model",
      priceData: {
        mode: "chat",
        display_name: "Advanced Model",
        litellm_provider: "openai",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        input_cost_per_second: 0.5,
        file_search_cost_per_1k_calls: 2,
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="edit" initialData={initialData} defaultOpen />
      </NextIntlClientProvider>
    );

    await act(async () => {
      await flushPromises();
    });

    const extraFieldsInput = document.getElementById(
      "extraFieldsJson"
    ) as HTMLTextAreaElement | null;
    expect(extraFieldsInput).toBeTruthy();
    expect(extraFieldsInput?.value).toContain('"input_cost_per_second": 0.5');
    expect(extraFieldsInput?.value).toContain('"file_search_cost_per_1k_calls": 2');

    await act(async () => {
      setReactInputValue(
        extraFieldsInput!,
        JSON.stringify({
          input_cost_per_second: 0.75,
          file_search_cost_per_1k_calls: 3,
        })
      );
    });

    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    expect(submit).toBeTruthy();

    await act(async () => {
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls.at(-1)?.[0] as Record<
      string,
      unknown
    >;
    expect(payload.extraFieldsJson).toContain('"input_cost_per_second":0.75');
    expect(payload.extraFieldsJson).toContain('"file_search_cost_per_1k_calls":3');

    unmount();
  });
  test("编辑时应回填阶梯与分时规则，并在提交时合并进额外字段", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const initialData: ModelPrice = {
      id: 3,
      modelName: "tiered-model",
      priceData: {
        mode: "chat",
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000004,
        long_context_pricing: { threshold_tokens: 200000, input_multiplier: 2 },
        time_based_pricing: [
          {
            label: "Night",
            timezone: "Asia/Shanghai",
            start: "00:30",
            end: "08:30",
            multiplier: 0.5,
          },
        ],
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="edit" initialData={initialData} defaultOpen />
      </NextIntlClientProvider>
    );

    await act(async () => {
      await flushPromises();
    });

    // 阶梯 / 分时字段由编辑器管理，不再出现在高级字段 JSON 中
    const extraFieldsInput = document.getElementById(
      "extraFieldsJson"
    ) as HTMLTextAreaElement | null;
    expect(extraFieldsInput?.value ?? "").not.toContain("long_context_pricing");
    expect(extraFieldsInput?.value ?? "").not.toContain("time_based_pricing");

    const thresholdInput = document.querySelector(
      'input[id$="-threshold"]'
    ) as HTMLInputElement | null;
    expect(thresholdInput?.value).toBe("200000");
    const outputInput = document.querySelector('input[id$="-output"]') as HTMLInputElement | null;
    expect(outputInput).toBeTruthy();

    await act(async () => {
      setReactInputValue(thresholdInput!, "272000");
      setReactInputValue(outputInput!, "12");
    });

    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    await act(async () => {
      await flushPromises();
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    const extra = JSON.parse(payload.extraFieldsJson as string);
    expect(extra.long_context_pricing).toBeUndefined();
    expect(extra.long_context_pricing_tiers).toEqual([
      { threshold_tokens: 272000, input_multiplier: 2, output_cost_per_token: 0.000012 },
    ]);
    expect(extra.time_based_pricing).toEqual([
      { label: "Night", timezone: "Asia/Shanghai", start: "00:30", end: "08:30", multiplier: 0.5 },
    ]);

    unmount();
  });

  test("阶梯或分时规则无效时应阻止提交并提示", async () => {
    const messages = loadMessages();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const initialData: ModelPrice = {
      id: 4,
      modelName: "broken-window-model",
      priceData: {
        mode: "chat",
        input_cost_per_token: 0.000001,
        time_based_pricing: [{ start: "00:30", end: "08:30", multiplier: 0.5 }],
      },
      source: "manual",
      createdAt: now,
      updatedAt: now,
    };

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ModelPriceDrawer mode="edit" initialData={initialData} defaultOpen />
      </NextIntlClientProvider>
    );

    await act(async () => {
      await flushPromises();
    });

    const startInput = document.querySelector('input[id$="-start"]') as HTMLInputElement | null;
    expect(startInput?.value).toBe("00:30");
    await act(async () => {
      setReactInputValue(startInput!, "25:00");
    });

    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    await act(async () => {
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
    });

    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Window 1: enter the start as HH:MM (24h)."
    );

    unmount();
  });

  async function renderEdit(priceData: ModelPrice["priceData"]) {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const view = render(
      <NextIntlClientProvider locale="en" messages={loadMessages()}>
        <ModelPriceDrawer
          mode="edit"
          initialData={{
            id: 9,
            modelName: "dyn-model",
            priceData,
            source: "manual",
            createdAt: now,
            updatedAt: now,
          }}
          defaultOpen
        />
      </NextIntlClientProvider>
    );
    await act(async () => {
      await flushPromises();
    });
    return view;
  }

  async function clickConfirm() {
    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    await act(async () => {
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });
  }

  function submittedExtra(): Record<string, unknown> {
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    return JSON.parse(payload.extraFieldsJson as string);
  }

  test("图片生成模式下已有阶梯时编辑器保持可见，保存时保留阶梯", async () => {
    const tiers = [{ threshold_tokens: 128000, input_multiplier: 2 }];
    const { unmount } = await renderEdit({
      mode: "image_generation",
      output_cost_per_image: 0.04,
      long_context_pricing_tiers: tiers,
    });
    expect(document.querySelector('input[id$="-threshold"]')).toBeTruthy();
    await clickConfirm();
    expect(submittedExtra().long_context_pricing_tiers).toEqual(tiers);
    unmount();
  });

  test("图片生成模式按隐藏的 token 价推导阶梯占位（不用按图价），并保留隐藏的 token 价", async () => {
    const { unmount } = await renderEdit({
      mode: "image_generation",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      output_cost_per_image: 0.04,
      long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 2 }],
    });
    const tierInput = document.querySelector('input[id$="-input"]') as HTMLInputElement;
    const tierOutput = document.querySelector('input[id$="-output"]') as HTMLInputElement;
    expect(tierInput.placeholder).toBe("Base x2 = 2");
    expect(tierOutput.placeholder).toBe("Base 4");

    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.inputCostPerToken).toBe(0.000001);
    expect(payload.outputCostPerToken).toBe(0.000004);
    expect(payload.outputCostPerImage).toBe(0.04);
    unmount();
  });

  test("图片生成模式的缓存占位按 token 基础价推导出的档位倍率计算", async () => {
    // $2/M 输入基础价、$0.20/M 缓存读取基础价、档位输入 $4/M：计费按 x2 收取缓存读取 $0.40/M
    const { unmount } = await renderEdit({
      mode: "image_generation",
      supports_prompt_caching: true,
      input_cost_per_token: 0.000002,
      cache_read_input_token_cost: 0.0000002,
      output_cost_per_image: 0.04,
      long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000004 }],
    });
    const tierCacheRead = document.querySelector(
      'input[id^="tier-"][id$="-cacheRead"]'
    ) as HTMLInputElement;
    expect(tierCacheRead.placeholder).toBe("Base x2 = 0.4");
    unmount();
  });

  test("token 模式保留隐藏的按图价", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_image: 0.04,
    });
    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.outputCostPerImage).toBe(0.04);
    expect(payload.inputCostPerToken).toBeCloseTo(0.000001, 15);
    unmount();
  });

  test("切换到图片生成模式后阶梯仍会校验", async () => {
    // 等价于把带阶梯的 chat 模型切到 image_generation：编辑器仍可见，无效阶梯阻止保存
    const { unmount } = await renderEdit({
      mode: "image_generation",
      output_cost_per_image: 0.04,
      long_context_pricing_tiers: [{ threshold_tokens: 128000, input_multiplier: 2 }],
    });
    const threshold = document.querySelector('input[id$="-threshold"]') as HTMLInputElement;
    await act(async () => {
      setReactInputValue(threshold, "0");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Tier 1: the threshold must be a positive integer."
    );
    unmount();
  });

  test("已有缓存价但未标记 supports_prompt_caching 时保存不丢弃缓存价", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      cache_read_input_token_cost: 0.0000001,
    });
    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.supportsPromptCaching).toBe(true);
    expect(payload.cacheReadInputTokenCost).toBeCloseTo(0.0000001, 15);
    unmount();
  });

  test("显式 supports_prompt_caching: false 保存时保持关闭，不按缓存价改为 true", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      supports_prompt_caching: false,
      input_cost_per_token: 0.000001,
      cache_read_input_token_cost: 0.0000001,
      cache_creation_input_token_cost: 0.00000125,
      cache_creation_input_token_cost_above_1hr: 0.000002,
    });
    // 无关的编辑：只改输出价
    await act(async () => {
      setReactInputValue(document.getElementById("outputPrice") as HTMLInputElement, "5");
    });
    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.supportsPromptCaching).toBe(false);
    // 关闭缓存能力时已有缓存价仍原样提交，不会被删除
    expect(payload.cacheReadInputTokenCost).toBeCloseTo(0.0000001, 15);
    expect(payload.cacheCreationInputTokenCost).toBeCloseTo(0.00000125, 15);
    expect(payload.cacheCreationInputTokenCostAbove1hr).toBeCloseTo(0.000002, 15);
    expect(payload.outputCostPerToken).toBeCloseTo(0.000005, 15);
    unmount();
  });

  test("清空缓存价输入框会删除缓存价", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      supports_prompt_caching: true,
      input_cost_per_token: 0.000001,
      cache_read_input_token_cost: 0.0000001,
    });
    await act(async () => {
      setReactInputValue(document.getElementById("cacheReadPrice") as HTMLInputElement, "");
    });
    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.cacheReadInputTokenCost).toBeUndefined();
    unmount();
  });

  test("支持 responses 模式", async () => {
    const { unmount } = await renderEdit({ mode: "responses", input_cost_per_token: 0.000001 });
    expect(document.body.textContent).toContain("Responses");
    await clickConfirm();
    const payload = modelPricesActionMocks.upsertSingleModelPrice.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(payload.mode).toBe("responses");
    expect(payload.inputCostPerToken).toBeCloseTo(0.000001, 15);
    unmount();
  });

  test("高级字段 JSON 与编辑器同时配置分时规则时拒绝保存", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      time_based_pricing: [{ start: "00:30", end: "08:30", multiplier: 0.5 }],
    });
    const extraFieldsInput = document.getElementById("extraFieldsJson") as HTMLTextAreaElement;
    await act(async () => {
      setReactInputValue(
        extraFieldsInput,
        JSON.stringify({ time_based_pricing: [{ start: "01:00", end: "02:00", multiplier: 2 }] })
      );
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Time-of-day windows are set both in the window editor and in the advanced fields JSON. Keep only one."
    );
    unmount();
  });

  test("服务端动态定价错误按参数本地化并映射回编辑器行号", async () => {
    modelPricesActionMocks.upsertSingleModelPrice.mockResolvedValueOnce({
      ok: false,
      error: "动态定价配置无效: long_context_pricing_tiers[0].unresolvable",
      errorCode: "INVALID_DYNAMIC_PRICING",
      errorParams: { location: "long_context_pricing_tiers[0].unresolvable" },
    } as never);
    const { unmount } = await renderEdit({
      mode: "chat",
      long_context_pricing_tiers: [
        { threshold_tokens: 256000, output_cost_per_token: 0.00001 },
        { threshold_tokens: 128000, input_multiplier: 2 },
      ],
    });
    await clickConfirm();
    // 提交时按阈值排序，128000 是提交数组的第 0 项、编辑器的第 2 行
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Tier 2: a multiplier has no matching base price (for example an output multiplier without a base output price); set that base price or an explicit tier price."
    );
    unmount();
  });

  test("服务端错误参数为 field/index/reason 时同样本地化，未知错误回退原文", async () => {
    modelPricesActionMocks.upsertSingleModelPrice
      .mockResolvedValueOnce({
        ok: false,
        error: "raw",
        errorCode: "INVALID_DYNAMIC_PRICING",
        errorParams: { field: "time_based_pricing", index: 0, reason: "effective_range" },
      } as never)
      .mockResolvedValueOnce({ ok: false, error: "plain failure" } as never);
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      time_based_pricing: [{ start: "00:30", end: "08:30", multiplier: 0.5 }],
    });
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith(
      "Window 1: the effective start must be earlier than the end."
    );
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith("plain failure");
    modelPricesActionMocks.upsertSingleModelPrice.mockResolvedValueOnce({
      ok: false,
      error: "Bad request",
      errorCode: "INVALID_DYNAMIC_PRICING",
      errorParams: {
        field: "pricing.google-vertex.time_based_pricing",
        index: 0,
        reason: "start",
      },
    } as never);
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith(
      "Provider google-vertex: Window 1: the start must be HH:MM (24h)."
    );
    modelPricesActionMocks.upsertSingleModelPrice.mockResolvedValueOnce({
      ok: false,
      error: "Bad request",
      errorCode: "INVALID_DYNAMIC_PRICING",
      errorParams: {
        field: "pricing.vertex@eu.time_based_pricing",
        index: 0,
        reason: "provider_scope_unsupported",
      },
    } as never);
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith(
      "Provider vertex@eu: Window 1: tier and time-window rules are only supported at the top level, not inside a provider entry."
    );
    unmount();
  });

  test("非空的负数价格阻止保存并标出输入框", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000012,
    });
    const input = document.getElementById("inputPrice") as HTMLInputElement;
    await act(async () => {
      setReactInputValue(input, "-1");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Input Price ($/M tokens): enter a non-negative number, or leave it empty."
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await act(async () => {
      setReactInputValue(input, "");
    });
    expect(input.getAttribute("aria-invalid")).toBeNull();
    // 留空表示不设置，可以保存
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    unmount();
  });

  test("重新预填时清除上次的价格输入框错误高亮", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderWith = (priceData: ModelPrice["priceData"]) =>
      act(() => {
        root.render(
          <NextIntlClientProvider locale="en" messages={loadMessages()}>
            <ModelPriceDrawer
              mode="edit"
              initialData={{
                id: 9,
                modelName: "dyn-model",
                priceData,
                source: "manual",
                createdAt: now,
                updatedAt: now,
              }}
              defaultOpen
            />
          </NextIntlClientProvider>
        );
      });
    renderWith({ mode: "chat", input_cost_per_token: 0.000001 });
    await act(async () => {
      await flushPromises();
    });
    const input = document.getElementById("inputPrice") as HTMLInputElement;
    await act(async () => {
      setReactInputValue(input, "-1");
    });
    await clickConfirm();
    expect(document.getElementById("inputPrice")?.getAttribute("aria-invalid")).toBe("true");

    // initialData 变化会重新预填：输入框恢复为有效值，旧的错误高亮也应清除
    renderWith({ mode: "chat", input_cost_per_token: 0.000002 });
    await act(async () => {
      await flushPromises();
    });
    const refreshed = document.getElementById("inputPrice") as HTMLInputElement;
    expect(refreshed.value).toBe("2");
    expect(refreshed.getAttribute("aria-invalid")).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  test("服务端 INVALID_PRICE 错误按字段本地化并标出对应输入框", async () => {
    modelPricesActionMocks.upsertSingleModelPrice
      .mockResolvedValueOnce({
        ok: false,
        error: "Bad Request",
        errorCode: "INVALID_PRICE",
        errorParams: { field: "output_cost_per_token" },
      } as never)
      .mockResolvedValueOnce({
        ok: false,
        error: "Bad Request",
        errorCode: "INVALID_PRICE",
        errorParams: { field: "input_cost_per_token_above_200k_tokens" },
      } as never)
      .mockResolvedValueOnce({
        ok: false,
        error: "Bad Request",
        errorCode: "INVALID_PRICE",
      } as never);
    const { unmount } = await renderEdit({ mode: "chat", input_cost_per_token: 0.000001 });
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith(
      "Price field output_cost_per_token must be a non-negative number."
    );
    expect(document.getElementById("outputPrice")?.getAttribute("aria-invalid")).toBe("true");
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith(
      "Price field input_cost_per_token_above_200k_tokens must be a non-negative number."
    );
    await clickConfirm();
    expect(sonnerMocks.toast.error).toHaveBeenLastCalledWith("Bad Request");
    unmount();
  });

  test("阶梯占位按高级字段中的同阈值平铺价预览", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      output_cost_per_token_above_200k_tokens: 0.000008,
      long_context_pricing_tiers: [{ threshold_tokens: 200000, input_cost_per_token: 0.000002 }],
    });
    const tierOutput = document.querySelector(
      'input[id^="tier-"][id$="-output"]'
    ) as HTMLInputElement;
    expect(tierOutput.placeholder).toBe("Long-context 8");
    unmount();
  });

  function setBadInput(input: HTMLInputElement, bad: boolean) {
    Object.defineProperty(input, "validity", {
      configurable: true,
      value: { badInput: bad, valid: !bad },
    });
  }

  test("浏览器无法解析的价格输入（validity.badInput）阻止保存，而不是当作留空", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000012,
    });
    const input = document.getElementById("inputPrice") as HTMLInputElement;
    // 例如输入 "1e"：value 报告为空串，但 validity.badInput 为 true
    setBadInput(input, true);
    await act(async () => {
      setReactInputValue(input, "");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Input Price ($/M tokens): enter a non-negative number, or leave it empty."
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    setBadInput(input, false);
    await act(async () => {
      setReactInputValue(input, "4");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    unmount();
  });

  test("阶梯价格输入无法解析时阻止保存并保留原价", async () => {
    const { unmount } = await renderEdit({
      mode: "chat",
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000004,
      long_context_pricing_tiers: [
        { threshold_tokens: 200000, input_cost_per_token: 0.000002, output_cost_per_token: 8e-6 },
      ],
    });
    const tierInput = document.querySelector(
      'input[id^="tier-"][id$="-input"]'
    ) as HTMLInputElement;
    setBadInput(tierInput, true);
    await act(async () => {
      setReactInputValue(tierInput, "");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalled();
    setBadInput(tierInput, false);
    await act(async () => {
      setReactInputValue(tierInput, "2");
    });
    await clickConfirm();
    expect(modelPricesActionMocks.upsertSingleModelPrice).toHaveBeenCalled();
    unmount();
  });
});
