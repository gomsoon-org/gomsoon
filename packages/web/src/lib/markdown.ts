export type TableAlignment = "left" | "center" | "right";

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "task-list"; items: { text: string; checked: boolean }[] }
  | { kind: "hr" }
  | { kind: "blockquote"; text: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "table"; headers: string[]; alignments?: TableAlignment[]; rows: string[][] };

export {
  parseCodeSpanTokens,
  parseInlineTokens,
  sanitizeMarkdownHref,
  type InlineToken,
  type ParseInlineOptions,
} from "@gomsoon/protocol";

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line) && line.includes("|");
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] {
  return splitTableRow(line).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

const HR_RE = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const TASK_ITEM_RE = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/;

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

    // Fenced code block (supports ``` or ~~~ and info strings like ```ts title=foo)
    const fenceMatch = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^\\s*${fenceChar === "~" ? "~" : "`"}{${fenceLen},}\\s*$`);
      const info = (fenceMatch[2] ?? "").trim();
      const language = info.split(/\s+/)[0] || "text";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Heading (h1-h6)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push({ kind: "table", headers, alignments, rows });
      continue;
    }

    // Thematic break (horizontal rule)
    if (HR_RE.test(line)) {
      blocks.push({ kind: "hr" });
      i += 1;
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

    // GFM task list
    if (TASK_ITEM_RE.test(line)) {
      const items: { text: string; checked: boolean }[] = [];
      while (i < lines.length) {
        const m = TASK_ITEM_RE.exec(lines[i]!);
        if (!m) break;
        items.push({ checked: m[1]!.toLowerCase() === "x", text: m[2]! });
        i += 1;
      }
      blocks.push({ kind: "task-list", items });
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
        if (!ordered && TASK_ITEM_RE.test(lines[i]!)) break;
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
      !/^\s*(?:`{3,}|~{3,})/.test(lines[i]!) &&
      !/^#{1,6}\s+.+$/.test(lines[i]!.trim()) &&
      !HR_RE.test(lines[i]!) &&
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
