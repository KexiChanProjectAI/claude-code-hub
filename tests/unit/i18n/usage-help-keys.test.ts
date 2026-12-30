import { describe, expect, it } from "vitest";

import enConfig from "../../../messages/en/settings/config.json";
import enDashboard from "../../../messages/en/dashboard.json";
import en from "../../../messages/en/usageHelp.json";
import enMyUsage from "../../../messages/en/myUsage.json";
import jaConfig from "../../../messages/ja/settings/config.json";
import jaDashboard from "../../../messages/ja/dashboard.json";
import ja from "../../../messages/ja/usageHelp.json";
import jaMyUsage from "../../../messages/ja/myUsage.json";
import ruConfig from "../../../messages/ru/settings/config.json";
import ruDashboard from "../../../messages/ru/dashboard.json";
import ru from "../../../messages/ru/usageHelp.json";
import ruMyUsage from "../../../messages/ru/myUsage.json";
import zhCNConfig from "../../../messages/zh-CN/settings/config.json";
import zhCNDashboard from "../../../messages/zh-CN/dashboard.json";
import zhCN from "../../../messages/zh-CN/usageHelp.json";
import zhCNMyUsage from "../../../messages/zh-CN/myUsage.json";
import zhTWConfig from "../../../messages/zh-TW/settings/config.json";
import zhTWDashboard from "../../../messages/zh-TW/dashboard.json";
import zhTW from "../../../messages/zh-TW/usageHelp.json";
import zhTWMyUsage from "../../../messages/zh-TW/myUsage.json";

const locales = [
  { name: "en", page: en, dashboard: enDashboard, myUsage: enMyUsage, config: enConfig },
  { name: "zh-CN", page: zhCN, dashboard: zhCNDashboard, myUsage: zhCNMyUsage, config: zhCNConfig },
  { name: "zh-TW", page: zhTW, dashboard: zhTWDashboard, myUsage: zhTWMyUsage, config: zhTWConfig },
  { name: "ja", page: ja, dashboard: jaDashboard, myUsage: jaMyUsage, config: jaConfig },
  { name: "ru", page: ru, dashboard: ruDashboard, myUsage: ruMyUsage, config: ruConfig },
];

function findSection(node: unknown, key: string): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  const record = node as Record<string, unknown>;
  if (key in record) return record;
  for (const value of Object.values(record)) {
    const found = findSection(value, key);
    if (found) return found;
  }
  return null;
}

describe("usageHelp messages", () => {
  for (const locale of locales) {
    it(`${locale.name} defines every usage help string`, () => {
      expect(Object.keys(locale.page).sort()).toEqual(Object.keys(en).sort());
      for (const value of Object.values(locale.page)) {
        expect(typeof value === "string" && value.trim().length > 0).toBe(true);
      }
      expect(locale.dashboard.nav.usageHelp).toBeTruthy();
      expect(locale.myUsage.header.usageHelp).toBeTruthy();
      const form = findSection(locale.config, "usageHelpMarkdown");
      expect(form?.usageHelpMarkdown).toBeTruthy();
      expect(form?.usageHelpMarkdownDesc).toBeTruthy();
      expect(form?.usageHelpMarkdownPlaceholder).toBeTruthy();
    });
  }

  it("names the page 使用帮助 in zh-CN", () => {
    expect(zhCN.pageTitle).toBe("使用帮助");
    expect(zhCNDashboard.nav.usageHelp).toBe("使用帮助");
  });
});
