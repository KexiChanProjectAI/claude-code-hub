/**
 * @vitest-environment happy-dom
 */

import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { act, createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ModelPriceDrawer } from "@/app/[locale]/settings/prices/_components/model-price-drawer";
import type { ModelPrice } from "@/types/model-price";
import { loadMessages } from "./test-messages";

const modelPricesActionMocks = vi.hoisted(() => ({
  upsertSingleModelPrice: vi.fn(async () => ({ ok: true, data: null })),
}));
vi.mock("@/actions/model-prices", () => modelPricesActionMocks);

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

// Radix Select 在 happy-dom 中难以驱动：换成按钮实现，点击 data-select-value 即选中
const SelectContext = createContext<(value: string) => void>(() => {});
vi.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    onValueChange,
  }: {
    children: ReactNode;
    onValueChange: (value: string) => void;
  }) => <SelectContext.Provider value={onValueChange}>{children}</SelectContext.Provider>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => {
    const onValueChange = useContext(SelectContext);
    return (
      <button type="button" data-select-value={value} onClick={() => onValueChange(value)}>
        {children}
      </button>
    );
  },
}));

function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return () => {
    act(() => root.unmount());
    container.remove();
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function setValue(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function switchMode(mode: string) {
  await act(async () => {
    document
      .querySelector(`button[data-select-value="${mode}"]`)
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
  });
}

async function confirm(): Promise<Record<string, unknown>> {
  const submit = Array.from(document.querySelectorAll("button")).find(
    (el) => el.textContent?.trim() === "Confirm"
  );
  await act(async () => {
    submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    await flush();
  });
  const calls = modelPricesActionMocks.upsertSingleModelPrice.mock.calls as unknown as Array<
    [Record<string, unknown>]
  >;
  return calls[calls.length - 1][0];
}

async function renderEdit(priceData: ModelPrice["priceData"]) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const unmount = render(
    <NextIntlClientProvider locale="en" messages={loadMessages()}>
      <ModelPriceDrawer
        mode="edit"
        initialData={{
          id: 1,
          modelName: "switch-model",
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
    await flush();
  });
  return unmount;
}

const RECORD: ModelPrice["priceData"] = {
  mode: "chat",
  input_cost_per_token: 0.000003,
  output_cost_per_token: 0.000012,
  output_cost_per_image: 0.04,
};

describe("ModelPriceDrawer: switching between token and image modes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
  });

  test("chat -> image without edits keeps every price in its own unit", async () => {
    const unmount = await renderEdit(RECORD);
    expect((document.getElementById("outputPrice") as HTMLInputElement).value).toBe("12");
    await switchMode("image_generation");
    expect(document.getElementById("outputPrice")).toBeNull();
    expect((document.getElementById("outputPriceImage") as HTMLInputElement).value).toBe("0.04");

    const payload = await confirm();
    expect(payload.mode).toBe("image_generation");
    expect(payload.outputCostPerImage).toBe(0.04);
    expect(payload.inputCostPerToken).toBeCloseTo(0.000003, 15);
    expect(payload.outputCostPerToken).toBeCloseTo(0.000012, 15);
    unmount();
  });

  test("chat -> image with edits keeps the token edit and submits the image price as is", async () => {
    const unmount = await renderEdit(RECORD);
    act(() => setValue("outputPrice", "20"));
    await switchMode("image_generation");
    act(() => setValue("outputPriceImage", "0.08"));

    const payload = await confirm();
    // $20/M 不会被当成 $20/img 提交，按图价也不会写进 token 价
    expect(payload.outputCostPerImage).toBe(0.08);
    expect(payload.outputCostPerToken).toBeCloseTo(0.00002, 15);
    unmount();
  });

  test("image -> chat without edits keeps the stored token prices", async () => {
    const unmount = await renderEdit({ ...RECORD, mode: "image_generation" });
    await switchMode("chat");
    expect((document.getElementById("outputPrice") as HTMLInputElement).value).toBe("12");
    expect((document.getElementById("inputPrice") as HTMLInputElement).value).toBe("3");

    const payload = await confirm();
    expect(payload.mode).toBe("chat");
    expect(payload.outputCostPerToken).toBeCloseTo(0.000012, 15);
    expect(payload.outputCostPerImage).toBe(0.04);
    unmount();
  });

  test("image -> chat -> image keeps edits made in both modes", async () => {
    const unmount = await renderEdit({ ...RECORD, mode: "image_generation" });
    act(() => setValue("outputPriceImage", "0.1"));
    await switchMode("chat");
    act(() => setValue("inputPrice", "5"));
    await switchMode("image_generation");
    expect((document.getElementById("outputPriceImage") as HTMLInputElement).value).toBe("0.1");
    await switchMode("chat");
    expect((document.getElementById("inputPrice") as HTMLInputElement).value).toBe("5");

    const payload = await confirm();
    expect(payload.outputCostPerImage).toBe(0.1);
    expect(payload.inputCostPerToken).toBeCloseTo(0.000005, 15);
    expect(payload.outputCostPerToken).toBeCloseTo(0.000012, 15);
    unmount();
  });

  function typeUnparseable(id: string) {
    const input = document.getElementById(id) as HTMLInputElement;
    // 例如输入 "1e"：value 报告为空串，validity.badInput 为 true
    Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
    setValue(id, "");
  }

  async function clickConfirmOnly() {
    const submit = Array.from(document.querySelectorAll("button")).find(
      (el) => el.textContent?.trim() === "Confirm"
    );
    await act(async () => {
      submit?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flush();
      await flush();
    });
  }

  test("a hidden unparseable token price does not block saving in image mode", async () => {
    const unmount = await renderEdit(RECORD);
    act(() => typeUnparseable("inputPrice"));
    await clickConfirmOnly();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(document.getElementById("inputPrice")?.getAttribute("aria-invalid")).toBe("true");

    await switchMode("image_generation");
    const payload = await confirm();
    expect(payload.mode).toBe("image_generation");
    unmount();
  });

  test("the remounted token price input is no longer flagged after switching back", async () => {
    const unmount = await renderEdit(RECORD);
    act(() => typeUnparseable("inputPrice"));
    await clickConfirmOnly();
    await switchMode("image_generation");
    await switchMode("chat");
    expect(document.getElementById("inputPrice")?.getAttribute("aria-invalid")).toBeNull();
    const payload = await confirm();
    expect(payload.mode).toBe("chat");
    unmount();
  });

  test("an unparseable per-image price does not block saving in a token mode", async () => {
    const unmount = await renderEdit({ ...RECORD, mode: "image_generation" });
    act(() => typeUnparseable("outputPriceImage"));
    await clickConfirmOnly();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(document.getElementById("outputPriceImage")?.getAttribute("aria-invalid")).toBe("true");

    await switchMode("chat");
    await switchMode("image_generation");
    expect(document.getElementById("outputPriceImage")?.getAttribute("aria-invalid")).toBeNull();
    await switchMode("chat");
    const payload = await confirm();
    expect(payload.mode).toBe("chat");
    unmount();
  });

  test("switching between token modes keeps an unparseable token price blocked", async () => {
    const unmount = await renderEdit(RECORD);
    act(() => typeUnparseable("outputPrice"));
    await switchMode("completion");
    await clickConfirmOnly();
    expect(modelPricesActionMocks.upsertSingleModelPrice).not.toHaveBeenCalled();
    expect(document.getElementById("outputPrice")?.getAttribute("aria-invalid")).toBe("true");
    unmount();
  });
});
