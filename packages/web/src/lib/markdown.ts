export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "blockquote"; text: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "table"; headers: string[]; rows: string[][] };

export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "italic"; value: string }
  | { kind: "local"; label: string; path: string }
  | { kind: "link"; label: string; href: string };

export function sanitizeMarkdownHref(rawHref: string): string | null {
  const raw = rawHref.trim();
  const trimmed = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  if (/[\\\x00-\x1f]/.test(trimmed)) return null;
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    // Reject protocol-relative URLs (//evil.com) while allowing safe in-app hash/path anchors
    if (trimmed.startsWith("#") || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) {
      return trimmed;
    }
    return null;
  }
}

export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((<[^<>\n]+>|[^)\s]+)\)|(?<!\*)\*[^*\n]+\*(?!\*))/g;

  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ kind: "text", value: text.slice(lastIndex, idx) });
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push({ kind: "code", value: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push({ kind: "bold", value: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push({ kind: "italic", value: raw.slice(1, -1) });
    } else if (raw.startsWith("[")) {
      const label = match[2] ?? raw;
      const hrefRaw = match[3] ?? "";
      const safeHref = sanitizeMarkdownHref(hrefRaw);
      if (safeHref && /^\/(Users|Volumes|private|tmp|var|home|opt|Applications|Library|System|usr|etc)(?:\/|$)/.test(safeHref)) {
        tokens.push({ kind: "local", label, path: safeHref });
      } else if (safeHref) {
        tokens.push({ kind: "link", label, href: safeHref });
      } else {
        tokens.push({ kind: "text", value: label });
      }
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ kind: "text", value: text.slice(lastIndex) });
  }
  return tokens;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block (supports info strings like ```ts title=foo and unclosed streaming blocks)
    const fenceMatch = /^\s*```([^\n]*)$/.exec(line);
    if (fenceMatch) {
      const info = (fenceMatch[1] ?? "").trim();
      const language = info.split(/\s+/)[0] || "text";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length as 1 | 2 | 3 | 4,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", text: quoteLines.join("\n") });
      continue;
    }

    // Unordered or ordered list
    const unorderedMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    const orderedMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const items: string[] = [];
      const itemRe = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!);
        i += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph — always consume the current line first so partial markers (e.g. "- ", "# ")
    // can never cause an infinite loop.
    const paraLines: string[] = [lines[i]!];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^\s*```/.test(lines[i]!) &&
      !/^#{1,4}\s+.+$/.test(lines[i]!.trim()) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*+]\s+.+$/.test(lines[i]!) &&
      !/^\s*\d+\.\s+.+$/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}
