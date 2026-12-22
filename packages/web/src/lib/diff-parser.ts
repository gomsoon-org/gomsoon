export interface ParsedDiffLine {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  oldLine?: number;
  newLine?: number;
  text: string;
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseUnifiedDiffLines(patch: string): ParsedDiffLine[] {
  if (!patch) return [];
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const result: ParsedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;

  for (const line of rawLines) {
    const hunkMatch = HUNK_RE.exec(line);
    if (hunkMatch) {
      oldNum = Number.parseInt(hunkMatch[1]!, 10);
      newNum = Number.parseInt(hunkMatch[2]!, 10);
      inHunk = true;
      result.push({ kind: "hunk", text: line });
      continue;
    }

    if (!inHunk) {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") ||
        line.startsWith("rename ")
      ) {
        result.push({ kind: "meta", text: line });
      } else if (line.length > 0) {
        result.push({ kind: "ctx", text: line });
      }
      continue;
    }

    if (line.startsWith("+")) {
      result.push({ kind: "add", newLine: newNum++, text: line });
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", oldLine: oldNum++, text: line });
    } else if (line.startsWith("\\")) {
      result.push({ kind: "meta", text: line });
    } else {
      result.push({
        kind: "ctx",
        oldLine: oldNum++,
        newLine: newNum++,
        text: line.startsWith(" ") ? line : ` ${line}`,
      });
    }
  }

  return result;
}
