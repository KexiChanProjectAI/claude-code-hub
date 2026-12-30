import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { UsageHelpView } from "@/app/[locale]/help/_components/usage-help-view";
import { MarkdownContent } from "@/components/customs/markdown-content";

vi.mock("@/i18n/routing", () => ({
  Link: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const editLink = { href: "/settings/config", label: "Edit help" };

describe("UsageHelpView", () => {
  test("renders the Markdown document under a single page h1", () => {
    const html = renderToStaticMarkup(
      <UsageHelpView
        markdown={"# Getting started\n\n## Base URL\n\nUse `https://hub/v1`."}
        title="Help"
        description="From the admin"
        emptyText="Nothing yet"
      />
    );
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain(">Help</h1>");
    expect(html).toContain(">Getting started</h2>");
    expect(html).toContain(">Base URL</h3>");
    expect(html).toContain("<code");
    expect(html).not.toContain("Nothing yet");
  });

  test("shows the empty text when no Markdown is set", () => {
    const html = renderToStaticMarkup(
      <UsageHelpView
        markdown={null}
        title="Help"
        description="From the admin"
        emptyText="Nothing yet"
      />
    );
    expect(html).toContain("Nothing yet");
    expect(html).not.toContain('href="/settings/config"');
  });

  test("gives admins an edit link both when empty and when published", () => {
    const empty = renderToStaticMarkup(
      <UsageHelpView
        markdown={null}
        title="Help"
        description="From the admin"
        emptyText="Write it"
        editLink={editLink}
      />
    );
    expect(empty).toContain('<a href="/settings/config">Edit help</a>');

    const published = renderToStaticMarkup(
      <UsageHelpView
        markdown={"# Hi"}
        title="Help"
        description="From the admin"
        emptyText="Write it"
        editLink={editLink}
      />
    );
    expect(published).toContain('<a href="/settings/config">Edit help</a>');
  });
});

describe("MarkdownContent", () => {
  test("supports GitHub-flavored tables, task lists and strikethrough", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        variant="document"
        markdown={"| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n\n~~old~~"}
      />
    );
    expect(html).toContain("<table");
    expect(html).toContain("<td");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("list-none");
    expect(html).toContain("<del>old</del>");
  });

  test("strips raw HTML and unsafe link protocols", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent
        markdown={
          '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[x](javascript:alert(1))'
        }
      />
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });

  test("opens external links in a new tab and keeps relative links in place", () => {
    const html = renderToStaticMarkup(
      <MarkdownContent markdown={"[ext](https://example.com) [models](/models)"} />
    );
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer nofollow"'
    );
    expect(html).toMatch(/<a href="\/models" class=/);
  });

  test("compact variant shifts headings down one level", () => {
    const html = renderToStaticMarkup(<MarkdownContent markdown={"# Title\n\n## Sub"} />);
    expect(html).toContain(">Title</h2>");
    expect(html).toContain(">Sub</h3>");
  });
});
