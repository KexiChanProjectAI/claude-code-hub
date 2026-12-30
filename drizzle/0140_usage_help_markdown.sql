-- Admin-authored Markdown for the usage help page (/help), readable by every signed-in key.
ALTER TABLE "system_settings" ADD COLUMN IF NOT EXISTS "usage_help_markdown" text;
