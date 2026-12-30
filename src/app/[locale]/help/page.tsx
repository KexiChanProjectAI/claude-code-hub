import { getTranslations } from "next-intl/server";
import { redirect } from "@/i18n/routing";
import { getSession } from "@/lib/auth";
import { loadUsageHelpMarkdown } from "@/lib/usage-help";
import { UsageHelpView } from "./_components/usage-help-view";

export const dynamic = "force-dynamic";

export default async function HelpPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const session = await getSession({ allowReadOnlyAccess: true });
  if (!session) {
    return redirect({ href: "/login?from=/help", locale });
  }

  const [markdown, t] = await Promise.all([
    loadUsageHelpMarkdown(),
    getTranslations({ locale, namespace: "usageHelp" }),
  ]);

  const isAdmin = session.user.role === "admin";

  return (
    <UsageHelpView
      markdown={markdown}
      title={t("pageTitle")}
      description={t("pageDescription")}
      emptyText={isAdmin ? t("emptyAdmin") : t("empty")}
      editLink={
        isAdmin ? { href: "/settings/config#usage-help-markdown", label: t("edit") } : undefined
      }
    />
  );
}
