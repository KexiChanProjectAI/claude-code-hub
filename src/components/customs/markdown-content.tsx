import type { ReactNode } from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

const EXTERNAL_HREF = /^(?:[a-z][a-z\d+.-]*:)?\/\//i;

function MarkdownLink({ children, href }: { children?: ReactNode; href?: string }) {
  const external = !!href && EXTERNAL_HREF.test(href);
  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {})}
      className="text-primary underline underline-offset-2"
    >
      {children}
    </a>
  );
}

// No Tailwind typography plugin in this project, so style the elements directly.
const sharedComponents: Components = {
  p: ({ children }) => <p className="my-2 leading-relaxed">{children}</p>,
  // GFM task lists carry "contains-task-list"; their checkboxes replace the bullets.
  ul: ({ children, className }) =>
    className?.includes("contains-task-list") ? (
      <ul className="my-2 list-none space-y-1 pl-0 [&_input]:mr-2">{children}</ul>
    ) : (
      <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>
    ),
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
  a: ({ children, href }) => <MarkdownLink href={href}>{children}</MarkdownLink>,
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="my-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border px-2 py-1">{children}</td>,
  hr: () => <hr className="my-4 border-border" />,
  img: ({ src, alt }) =>
    typeof src === "string" ? (
      <img src={src} alt={alt ?? ""} className="my-2 max-w-full rounded-md" loading="lazy" />
    ) : null,
};

// Embedded in a card under a page title: headings start one level down.
const compactComponents: Components = {
  ...sharedComponents,
  h1: ({ children }) => <h2 className="mt-4 mb-2 text-lg font-semibold first:mt-0">{children}</h2>,
  h2: ({ children }) => (
    <h3 className="mt-4 mb-2 text-base font-semibold first:mt-0">{children}</h3>
  ),
  h3: ({ children }) => (
    <h4 className="mt-3 mb-1.5 text-sm font-semibold first:mt-0">{children}</h4>
  ),
  h4: ({ children }) => <h5 className="mt-3 mb-1 text-sm font-medium first:mt-0">{children}</h5>,
};

// A whole document under a page title: Markdown "#" becomes the first section level (h2),
// so the page keeps a single h1 while the document keeps its own hierarchy.
const documentComponents: Components = {
  ...sharedComponents,
  h1: ({ children }) => (
    <h2 className="mt-8 mb-3 border-b pb-1.5 text-xl font-semibold first:mt-0">{children}</h2>
  ),
  h2: ({ children }) => <h3 className="mt-6 mb-2 text-lg font-semibold first:mt-0">{children}</h3>,
  h3: ({ children }) => (
    <h4 className="mt-5 mb-2 text-base font-semibold first:mt-0">{children}</h4>
  ),
  h4: ({ children }) => (
    <h5 className="mt-4 mb-1.5 text-sm font-semibold first:mt-0">{children}</h5>
  ),
  h5: ({ children }) => <h6 className="mt-3 mb-1 text-sm font-medium first:mt-0">{children}</h6>,
  h6: ({ children }) => <h6 className="mt-3 mb-1 text-sm font-medium first:mt-0">{children}</h6>,
};

interface MarkdownContentProps {
  markdown: string;
  /** "document" keeps heading levels; "compact" shifts them down for use inside a card. */
  variant?: "document" | "compact";
  className?: string;
}

/** Admin-authored Markdown (GitHub flavored), rendered with raw HTML sanitized. */
export function MarkdownContent({
  markdown,
  variant = "compact",
  className,
}: MarkdownContentProps) {
  return (
    <div className={cn("break-words", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={variant === "document" ? documentComponents : compactComponents}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
