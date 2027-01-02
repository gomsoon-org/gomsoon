import { describe, expect, it } from "vitest";
import { parseInlineTokens, parseMarkdownBlocks, sanitizeMarkdownHref } from "./markdown";

describe("markdown parser and sanitizer", () => {
  it("parses headings, paragraphs, lists, blockquotes, tables, and fenced code blocks", () => {
    const md = [
      "# Workspace Summary",
      "",
      "Check `src/index.ts` and **bold** text with [docs](https://example.com).",
      "",
      "- First item",
      "- Second item",
      "",
      "> Quoted note",
      "",
      "```typescript",
      "const x = 1 < 2;",
      "```",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "list",
      "blockquote",
      "code",
    ]);
    const code = blocks[4];
    expect(code?.kind).toBe("code");
    if (code?.kind === "code") {
      expect(code.language).toBe("typescript");
      expect(code.code).toBe("const x = 1 < 2;");
    }
  });

  it("blocks javascript:, data:, and vbscript: links while allowing safe URLs", () => {
    expect(sanitizeMarkdownHref("https://github.com/gomsoon-org/gomsoon")).toBe(
      "https://github.com/gomsoon-org/gomsoon",
    );
    expect(sanitizeMarkdownHref("http://127.0.0.1:7420")).toBe("http://127.0.0.1:7420/");
    expect(sanitizeMarkdownHref("mailto:test@example.com")).toBe("mailto:test@example.com");
    expect(sanitizeMarkdownHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownHref("  JaVaScRiPt:alert(1)")).toBeNull();
    expect(sanitizeMarkdownHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeMarkdownHref("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeMarkdownHref("//evil.example/phish")).toBeNull();
  });

  it("terminates cleanly without infinite loop on partial streaming list markers and titled code fences", () => {
    const tricky = [
      "- ",
      "1. ",
      "```ts title=example.ts",
      "const ok = true;",
      "```",
      "# ",
      ">",
    ].join("\n");

    const blocks = parseMarkdownBlocks(tricky);
    expect(blocks.length).toBeGreaterThan(0);
    const code = blocks.find((b) => b.kind === "code");
    expect(code?.kind).toBe("code");
    if (code?.kind === "code") {
      expect(code.language).toBe("ts");
      expect(code.code).toBe("const ok = true;");
    }
  });

  it("parses GFM task lists, h5/h6 headings, horizontal rules, and table column alignments", () => {
    const md = [
      "##### Subheading 5",
      "###### Subheading 6",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "---",
      "",
      "| Name | Count | Ratio |",
      "| :--- | ---: | :---: |",
      "| A | 10 | 50% |",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toEqual([
      { kind: "heading", level: 5, text: "Subheading 5" },
      { kind: "heading", level: 6, text: "Subheading 6" },
      {
        kind: "task-list",
        items: [
          { text: "Done item", checked: true },
          { text: "Open item", checked: false },
        ],
      },
      { kind: "hr" },
      {
        kind: "table",
        headers: ["Name", "Count", "Ratio"],
        alignments: ["left", "right", "center"],
        rows: [["A", "10", "50%"]],
      },
    ]);

    // Escaped pipes, single-column table, and rejecting mixed hr markers
    const edgeMd = [
      "-*_",
      "",
      "| Single |",
      "| --- |",
      "| a \\| b |",
    ].join("\n");
    expect(parseMarkdownBlocks(edgeMd)).toEqual([
      { kind: "paragraph", text: "-*_" },
      { kind: "table", headers: ["Single"], alignments: ["left"], rows: [["a | b"]] },
    ]);
  });
});

it("keeps absolute Mac paths separate from web links and in-app routes", () => {
  for (const path of ["/private/tmp/mock.html", "/tmp/Mockup (1).pdf", "/Volumes/My Files"]) {
    expect(parseInlineTokens(`[📱 Compare](<${path}>)`)).toEqual([{ kind: "local", label: "📱 Compare", path }]);
  }
  expect(parseInlineTokens("[folder](/tmp/docs)")[0]?.kind).toBe("local");
  for (const href of ["/settings", "#hash", "<https://example.org>"]) {
    expect(parseInlineTokens(`[link](${href})`)[0]?.kind).toBe("link");
  }
  for (const href of ["<//host/share>", "<javascript:alert(1)>", "<data:text/html,x>"]) {
    expect(parseInlineTokens(`[link](${href})`)).toEqual([{ kind: "text", value: "link" }]);
  }
});

it("parses local file:// links as local tokens while rejecting unsafe file:// URLs", () => {
  expect(sanitizeMarkdownHref("file:///tmp/grilling/cli-session-import/round-1.html")).toBeNull();
  expect(parseInlineTokens("[round-1.html](file:///tmp/grilling/cli-session-import/round-1.html)")).toEqual([
    { kind: "local", label: "round-1.html", path: "/tmp/grilling/cli-session-import/round-1.html" },
  ]);
  expect(parseInlineTokens("[round-1.html](file://localhost/tmp/grilling/round-1.html)")).toEqual([
    { kind: "local", label: "round-1.html", path: "/tmp/grilling/round-1.html" },
  ]);
  expect(parseInlineTokens("[My Doc.pdf](file:///Volumes/My%20Files/My%20Doc.pdf)")).toEqual([
    { kind: "local", label: "My Doc.pdf", path: "/Volumes/My Files/My Doc.pdf" },
  ]);
  expect(parseInlineTokens("[Mockup](<file:///tmp/My Doc (1).html>)")).toEqual([
    { kind: "local", label: "Mockup", path: "/tmp/My Doc (1).html" },
  ]);
  expect(parseInlineTokens("[notes.md](file:///private/tmp/notes.md#L10-L20)")).toEqual([
    { kind: "local", label: "notes.md", path: "/private/tmp/notes.md" },
  ]);
  expect(parseInlineTokens("![shot](file:///tmp/shot.png)")).toEqual([
    { kind: "local", label: "shot", path: "/tmp/shot.png", image: true },
  ]);
  for (const bad of [
    "file://evil.example/tmp/a.html",
    "file:///not-allowed/a.html",
    "file:///tmp/a%2Fb.html",
    "file:///tmp/a%5Cb.html",
    "file:///tmp/a%00b.html",
    "file:///tmp/%E0%A4%A",
    "file:////tmp/a.html",
  ]) {
    expect(parseInlineTokens(`[link](${bad})`), bad).toEqual([{ kind: "text", value: "link" }]);
  }
});

it("recognizes bare URLs, bare local paths, home paths, sandbox links, and particle boundaries", () => {
  expect(parseInlineTokens("See https://example.com/a_(b).")).toEqual([
    { kind: "text", value: "See " },
    { kind: "link", label: "https://example.com/a_(b)", href: "https://example.com/a_(b)" },
    { kind: "text", value: "." },
  ]);

  // Bare URLs strip unbalanced closing brackets and attached particles without corrupting host/path.
  expect(parseInlineTokens("[https://example.com/a] and https://example.com\uC5D0\uC11C")).toEqual([
    { kind: "text", value: "[" },
    { kind: "link", label: "https://example.com/a", href: "https://example.com/a" },
    { kind: "text", value: "] and " },
    { kind: "link", label: "https://example.com", href: "https://example.com/" },
    { kind: "text", value: "\uC5D0\uC11C" },
  ]);

  expect(parseInlineTokens("HTML: /Users/dev/Desktop/projects/hq/briefings/2026-12-28.html")).toEqual([
    { kind: "text", value: "HTML: " },
    {
      kind: "local",
      label: "/Users/dev/Desktop/projects/hq/briefings/2026-12-28.html",
      path: "/Users/dev/Desktop/projects/hq/briefings/2026-12-28.html",
    },
  ]);

  expect(parseInlineTokens("/Users/dev/notes/note.md\uC5D0\uC11C /Users/dev/repo\uC5D0\uC11C")).toEqual([
    { kind: "local", label: "/Users/dev/notes/note.md", path: "/Users/dev/notes/note.md" },
    { kind: "text", value: "\uC5D0\uC11C " },
    { kind: "local", label: "/Users/dev/repo", path: "/Users/dev/repo" },
    { kind: "text", value: "\uC5D0\uC11C" },
  ]);

  expect(parseInlineTokens("Open ~/Desktop/report.html:42\uC785\uB2C8\uB2E4")).toEqual([
    { kind: "text", value: "Open " },
    { kind: "local", label: "~/Desktop/report.html:42", path: "~/Desktop/report.html:42" },
    { kind: "text", value: "\uC785\uB2C8\uB2E4" },
  ]);

  expect(parseInlineTokens("[briefing](sandbox:/Users/dev/Desktop/briefing.html)")).toEqual([
    { kind: "local", label: "briefing", path: "/Users/dev/Desktop/briefing.html" },
  ]);

  expect(parseInlineTokens("[home](<~/My Docs/a.html>) [sb](<sandbox:/Users/dev/My Docs/b.html>)")).toEqual([
    { kind: "local", label: "home", path: "~/My Docs/a.html" },
    { kind: "text", value: " " },
    { kind: "local", label: "sb", path: "/Users/dev/My Docs/b.html" },
  ]);

  expect(parseInlineTokens("file:///tmp/demo.html and sandbox:/tmp/out.pdf")).toEqual([
    { kind: "local", label: "file:///tmp/demo.html", path: "/tmp/demo.html" },
    { kind: "text", value: " and " },
    { kind: "local", label: "sandbox:/tmp/out.pdf", path: "/tmp/out.pdf" },
  ]);

  expect(parseInlineTokens("Check packages/web/src/App.tsx:12", { cwd: "/Users/dev/repo" })).toEqual([
    { kind: "text", value: "Check " },
    {
      kind: "local",
      label: "packages/web/src/App.tsx:12",
      path: "/Users/dev/repo/packages/web/src/App.tsx:12",
    },
  ]);

  // Avoid false positives on ratios, versions, host:port, and block parent/encoded traversal even with cwd.
  expect(
    parseInlineTokens("ratio 2/3, 2/3:10, 16:9, localhost:3000, yes/no, and/or:3, v0.1.50", {
      cwd: "/Users/dev/repo",
    }),
  ).toEqual([
    { kind: "text", value: "ratio 2/3, 2/3:10, 16:9, localhost:3000, yes/no, and/or:3, v0.1.50" },
  ]);
  expect(parseInlineTokens("(/Users/dev/a.html) [/Users/dev/b.html]")).toEqual([
    { kind: "text", value: "(" },
    { kind: "local", label: "/Users/dev/a.html", path: "/Users/dev/a.html" },
    { kind: "text", value: ") [" },
    { kind: "local", label: "/Users/dev/b.html", path: "/Users/dev/b.html" },
    { kind: "text", value: "]" },
  ]);
  expect(parseInlineTokens("[escape](../secret.txt) [enc](%2e%2e/secret.txt)", { cwd: "/Users/dev/repo" })).toEqual([
    { kind: "text", value: "escape enc" },
  ]);
});
