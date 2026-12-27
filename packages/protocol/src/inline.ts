export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "italic"; value: string }
  | { kind: "local"; label: string; path: string; image?: true }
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
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|!?\[([^\]\n]*)\]\((<[^<>\n]+>|[^)\s]+)\)|(?<!\*)\*[^*\n]+\*(?!\*))/g;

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
    } else if (raw.startsWith("[") || raw.startsWith("![")) {
      const label = match[2] ?? raw;
      const hrefRaw = match[3] ?? "";
      const safeHref = sanitizeMarkdownHref(hrefRaw);
      if (safeHref && /^\/(Users|Volumes|private|tmp|var|home|opt|Applications|Library|System|usr|etc)(?:\/|$)/.test(safeHref)) {
        tokens.push({ kind: "local", label: label || safeHref.split("/").pop() || safeHref, path: safeHref, ...(raw.startsWith("!") ? { image: true as const } : {}) });
      } else if (safeHref) {
        tokens.push({ kind: "link", label: label || safeHref, href: safeHref });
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
