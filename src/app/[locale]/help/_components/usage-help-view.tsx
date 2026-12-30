import { LifeBuoy } from "lucide-react";
import { MarkdownContent } from "@/components/customs/markdown-content";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Link } from "@/i18n/routing";

interface UsageHelpViewProps {
  markdown: string | null;
  title: string;
  description: string;
  emptyText: string;
  /** Shown to admins only: where the content is edited. */
  editLink?: { href: string; label: string };
}

export function UsageHelpView({
  markdown,
  title,
  description,
  emptyText,
  editLink,
}: UsageHelpViewProps) {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold leading-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {editLink && markdown ? (
          <Button asChild variant="outline" size="sm">
            <Link href={editLink.href}>{editLink.label}</Link>
          </Button>
        ) : null}
      </div>
      <Card>
        <CardContent className="text-sm md:px-6 lg:px-8">
          {markdown ? (
            <MarkdownContent markdown={markdown} variant="document" className="max-w-4xl" />
          ) : (
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <LifeBuoy className="h-8 w-8 text-muted-foreground" />
              <p className="text-muted-foreground">{emptyText}</p>
              {editLink ? (
                <Button asChild size="sm">
                  <Link href={editLink.href}>{editLink.label}</Link>
                </Button>
              ) : null}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
