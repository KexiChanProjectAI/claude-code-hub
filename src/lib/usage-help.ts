import { getCachedSystemSettings } from "@/lib/config/system-settings-cache";
import { logger } from "@/lib/logger";

/** Admin-authored usage help Markdown, or null when unset or unreadable. */
export async function loadUsageHelpMarkdown(): Promise<string | null> {
  try {
    const settings = await getCachedSystemSettings();
    const markdown = settings.usageHelpMarkdown?.trim();
    return markdown ? markdown : null;
  } catch (error) {
    logger.warn("[UsageHelp] Failed to load usage help markdown", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
