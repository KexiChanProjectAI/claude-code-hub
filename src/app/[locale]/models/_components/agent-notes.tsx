import { MarkdownContent } from "@/components/customs/markdown-content";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface AgentNotesProps {
  markdown: string | null;
  title: string;
}

/** Admin-authored notes, rendered from Markdown with HTML sanitized. */
export function AgentNotes({ markdown, title }: AgentNotesProps) {
  if (!markdown) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="text-sm">
        <MarkdownContent markdown={markdown} />
      </CardContent>
    </Card>
  );
}
