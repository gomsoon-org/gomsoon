export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "italic"; value: string }
  | { kind: "local"; label: string; path: string; image?: true }
  | { kind: "link"; label: string; href: string };

const LOCAL_PATH_RE =
  /^\/(Users|Volumes|private|tmp|var|home|opt|Applications|Library|System|usr|etc)(?:\/|$)/;

function parseLocalFileUrl(rawHref: string): string | null {
  const raw = rawHref.trim();
  const trimmed = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  if (!/^file:\/\//i.test(trimmed) || /^file:\/\/\/\//i.test(trimmed) || /[\\\x00-\x1f]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") return null;
  if (parsed.pathname.startsWith("//") || /%(?:0[0-9a-f]|1[0-9a-f]|2f|5c)/i.test(parsed.pathname)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (/[\\\x00-\x1f]/.test(decoded) || !LOCAL_PATH_RE.test(decoded)) return null;
  return decoded;
}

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
      const localPath =
        safeHref && LOCAL_PATH_RE.test(safeHref) ? safeHref : parseLocalFileUrl(hrefRaw);
      if (localPath) {
        tokens.push({
          kind: "local",
          label: label || localPath.split("/").pop() || localPath,
          path: localPath,
          ...(raw.startsWith("!") ? { image: true as const } : {}),
        });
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
