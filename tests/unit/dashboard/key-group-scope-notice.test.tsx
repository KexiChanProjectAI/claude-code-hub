/**
 * @vitest-environment happy-dom
 *
 * KeyGroupScopeNotice: routing intersects a key's groups with the user's grant, so admins are
 * warned about ungranted key groups (amber) and about keys with no granted group at all (red).
 */

import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, test } from "vitest";
import { KeyGroupScopeNotice } from "@/app/[locale]/dashboard/_components/user/forms/key-group-scope-notice";

const dashboard = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "messages/en/dashboard.json"), "utf8")
);

function render(userProviderGroup: string | null, keyProviderGroup: string | null): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <NextIntlClientProvider locale="en" messages={{ dashboard }} timeZone="UTC">
        <KeyGroupScopeNotice
          userProviderGroup={userProviderGroup}
          keyProviderGroup={keyProviderGroup}
        />
      </NextIntlClientProvider>
    );
  });
  return container;
}

describe("KeyGroupScopeNotice", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  test("renders nothing when the key stays inside the grant or follows it", () => {
    expect(render("vendorA,vendorB", "vendorB").textContent).toBe("");
    expect(render("vendorA,vendorB", "*").textContent).toBe("");
    expect(render("*", "vendorZ").textContent).toBe("");
  });

  test("renders nothing when the user's grant is unknown", () => {
    expect(render(null, "vendorZ").textContent).toBe("");
  });

  test("warns about key groups the user is not granted", () => {
    const container = render("vendorA,vendorB", "vendorB,vendorC");
    expect(container.textContent).toBe("Not granted to this user: vendorC");
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  test("alerts when no key group is granted", () => {
    const container = render("vendorB,vendorA", "default");
    const alert = container.querySelector("[role=alert]");
    expect(alert?.textContent).toContain("No overlap with the user's allowed groups");
    expect(alert?.textContent).toContain("vendorA, vendorB");
  });
});
