import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({ settings: vi.fn() }));

vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: mocks.settings,
}));

import { loadUsageHelpMarkdown } from "@/lib/usage-help";

describe("loadUsageHelpMarkdown", () => {
  beforeEach(() => mocks.settings.mockReset());

  test("returns the trimmed Markdown", async () => {
    mocks.settings.mockResolvedValue({ usageHelpMarkdown: "\n# Help\n\n" });
    await expect(loadUsageHelpMarkdown()).resolves.toBe("# Help");
  });

  test("returns null when unset or blank", async () => {
    mocks.settings.mockResolvedValueOnce({ usageHelpMarkdown: null });
    await expect(loadUsageHelpMarkdown()).resolves.toBeNull();
    mocks.settings.mockResolvedValueOnce({ usageHelpMarkdown: "   " });
    await expect(loadUsageHelpMarkdown()).resolves.toBeNull();
  });

  test("returns null when settings cannot be read", async () => {
    mocks.settings.mockRejectedValueOnce(new Error("db down"));
    await expect(loadUsageHelpMarkdown()).resolves.toBeNull();
  });
});
