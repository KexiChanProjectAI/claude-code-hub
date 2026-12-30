import { redirect } from "@/i18n/routing";

/** The old built-in usage docs were folded into the admin-written usage help page. */
export default async function UsageDocRedirect({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  return redirect({ href: "/help", locale });
}
