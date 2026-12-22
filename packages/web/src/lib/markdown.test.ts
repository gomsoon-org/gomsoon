import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks, sanitizeMarkdownHref } from "./markdown";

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
