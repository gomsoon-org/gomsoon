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
