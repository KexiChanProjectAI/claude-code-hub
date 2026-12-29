/**
 * @vitest-environment happy-dom
 */

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { UploadPriceDialog } from "@/app/[locale]/settings/prices/_components/upload-price-dialog";
import type { PriceUpdateResult } from "@/types/model-price";
import { loadMessages } from "./test-messages";

const modelPricesActionMocks = vi.hoisted(() => ({
  uploadPriceTable: vi.fn(async () => ({ ok: true, data: null as PriceUpdateResult | null })),
}));
vi.mock("@/actions/model-prices", () => modelPricesActionMocks);

const sonnerMocks = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock("sonner", () => sonnerMocks);

const navigationMocks = vi.hoisted(() => {
  const push = vi.fn();
  return {
    __push: push,
    useRouter: () => ({ push }),
  };
});
vi.mock("@/i18n/routing", () => ({
  useRouter: navigationMocks.useRouter,
}));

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

function setFileInput(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [file],
  });
}

describe("UploadPriceDialog: 上传流程", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  test("选择非 JSON/TOML 文件应提示错误并跳过上传", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["x"], "prices.txt", { type: "text/plain" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
    });

    expect(modelPricesActionMocks.uploadPriceTable).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalled();

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("文件过大应提示错误并跳过上传", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    Object.defineProperty(file, "size", { configurable: true, value: 10 * 1024 * 1024 + 1 });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
    });

    expect(modelPricesActionMocks.uploadPriceTable).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalled();

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("上传成功应展示结果并触发 price-data-updated 事件", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const result: PriceUpdateResult = {
      added: ["a", "b"],
      updated: ["c"],
      unchanged: [],
      failed: [],
      total: 3,
    };
    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: true, data: result });

    const priceUpdatedListener = vi.fn();
    window.addEventListener("price-data-updated", priceUpdatedListener);

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.uploadPriceTable).toHaveBeenCalledWith("{}");
    expect(sonnerMocks.toast.success).toHaveBeenCalled();
    expect(priceUpdatedListener).toHaveBeenCalled();

    // 结果视图应出现 total 数字
    expect(document.body.textContent).toContain("3");

    window.removeEventListener("price-data-updated", priceUpdatedListener);
    globalThis.fetch = originalFetch;
    unmount();
  });

  test("上传成功包含 failed/unchanged 时应渲染对应区块", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const result: PriceUpdateResult = {
      added: [],
      updated: [],
      unchanged: ["same"],
      failed: ["bad-model"],
      total: 2,
    };
    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: true, data: result });

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(document.body.textContent).toContain("Failed:");
    expect(document.body.textContent).toContain("Skipped:");

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("上传失败（ok=false）应提示 updateFailed", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: false, error: "bad" });

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.uploadPriceTable).toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalled();

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("上传失败（data=null）应提示 updateFailed", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: true, data: null });

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(modelPricesActionMocks.uploadPriceTable).toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalled();
    expect(sonnerMocks.toast.success).not.toHaveBeenCalled();

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("uploading=true 时应阻止关闭对话框", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    let resolveUpload: ((value: unknown) => void) | null = null;
    const uploadPromise = new Promise((resolve) => {
      resolveUpload = resolve;
    });
    modelPricesActionMocks.uploadPriceTable.mockReturnValueOnce(uploadPromise as never);

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
    });

    const closeButton = document.querySelector(
      '[data-slot="dialog-close"]'
    ) as HTMLButtonElement | null;
    expect(closeButton).toBeTruthy();

    await act(async () => {
      closeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
    });

    // uploading 阶段关闭应被阻止：对话框内容仍存在
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeTruthy();

    resolveUpload?.({ ok: false, error: "bad" });

    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    globalThis.fetch = originalFetch;
    unmount();
  });

  test("isRequired=true 且有更新时，点击底部按钮应通过本地化路由跳转 dashboard", async () => {
    const messages = loadMessages();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, data: { count: 1 } }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.fetch = fetchMock as any;

    const result: PriceUpdateResult = {
      added: ["a"],
      updated: [],
      unchanged: [],
      failed: [],
      total: 1,
    };
    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: true, data: result });

    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <UploadPriceDialog defaultOpen isRequired />
      </NextIntlClientProvider>
    );

    const input = document.getElementById("price-file-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    const file = new File(["{}"], "prices.json", { type: "application/json" });
    setFileInput(input!, file);

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    const footerButton = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    expect(footerButton).toBeTruthy();

    await act(async () => {
      footerButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushPromises();
    });

    expect(navigationMocks.__push).toHaveBeenCalledWith("/dashboard");

    globalThis.fetch = originalFetch;
    unmount();
  });

  async function uploadWithResult(result: PriceUpdateResult) {
    modelPricesActionMocks.uploadPriceTable.mockResolvedValueOnce({ ok: true, data: result });
    const view = render(
      <NextIntlClientProvider locale="en" messages={loadMessages()}>
        <UploadPriceDialog defaultOpen />
      </NextIntlClientProvider>
    );
    const input = document.getElementById("price-file-input") as HTMLInputElement;
    setFileInput(input, new File(["{}"], "prices.json", { type: "application/json" }));
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });
    return view;
  }

  test("全部条目失败时提示失败而不是成功，并展示本地化失败原因", async () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    const { unmount } = await uploadWithResult({
      added: [],
      updated: [],
      unchanged: [],
      failed: ["bad-a", "bad-b", "bad-c", "bad-d"],
      total: 4,
      failedReasons: {
        "bad-a": "INVALID_DYNAMIC_PRICING: time_based_pricing[0].no_base_price",
        "bad-b": "INVALID_DYNAMIC_PRICING: long_context_pricing_tiers[1].duplicate_threshold",
        "bad-c": "INVALID_DYNAMIC_PRICING: pricing.google-vertex.time_based_pricing[0].start",
        "bad-d":
          "INVALID_DYNAMIC_PRICING: pricing.openrouter.long_context_pricing_tiers[0].provider_scope_unsupported",
      },
    });

    expect(sonnerMocks.toast.success).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.error).toHaveBeenCalledWith(
      "Update failed: none of the 4 models were saved"
    );
    const reasons = document.querySelector('[data-testid="price-upload-failed-reasons"]');
    expect(reasons?.textContent).toContain(
      "bad-a: Window 1: time-of-day windows need a base price; set the model's base price first."
    );
    expect(reasons?.textContent).toContain("bad-b: Tier 2: another tier has the same threshold.");
    expect(reasons?.textContent).toContain(
      "bad-c: Provider google-vertex: Window 1: the start must be HH:MM (24h)."
    );
    expect(reasons?.textContent).toContain(
      "bad-d: Provider openrouter: Tier 1: tier and time-window rules are only supported at the top level, not inside a provider entry."
    );
    expect(reasons?.textContent).not.toContain("INVALID_DYNAMIC_PRICING");
    expect(
      dispatchSpy.mock.calls.some(([event]) => (event as Event).type === "price-data-updated")
    ).toBe(false);
    dispatchSpy.mockRestore();
    unmount();
  });

  test("部分失败时给出警告而不是成功提示", async () => {
    const { unmount } = await uploadWithResult({
      added: ["good"],
      updated: [],
      unchanged: [],
      failed: ["bad", "worse"],
      total: 3,
      failedReasons: { bad: "missing mode", worse: "INVALID_PRICE: input_cost_per_token" },
    });

    expect(sonnerMocks.toast.success).not.toHaveBeenCalled();
    expect(sonnerMocks.toast.warning).toHaveBeenCalledWith(
      "Price table partly updated: 1 models updated, 2 failed"
    );
    expect(
      document.querySelector('[data-testid="price-upload-failed-reasons"]')?.textContent
    ).toContain("bad: missing mode");
    expect(
      document.querySelector('[data-testid="price-upload-failed-reasons"]')?.textContent
    ).toContain("worse: Price field input_cost_per_token must be a non-negative number.");
    unmount();
  });
});
