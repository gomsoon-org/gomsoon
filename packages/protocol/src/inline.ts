export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string }
  | { kind: "italic"; value: string }
  | { kind: "local"; label: string; path: string; image?: true }
  | { kind: "link"; label: string; href: string };

export interface ParseInlineOptions {
  /** Workspace root used to resolve relative file paths when present. */
  cwd?: string;
}

const LOCAL_PATH_RE =
  /^\/(Users|Volumes|private|tmp|var|home|opt|Applications|Library|System|usr|etc)(?:\/|$)/;

const HOME_PATH_RE = /^~\/[^<>()"'`\\\x00-\x1f]+$/;
const HOME_PATH_NO_SPACE_RE = /^~\/[^\s<>()"'`\\\x00-\x1f]+$/;

const SANDBOX_PATH_RE = /^sandbox:(\/(?!\/)[^<>()"'`\\\x00-\x1f]+)$/i;

const LINE_SUFFIX_SOURCE = String.raw`(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?)`;
export const LOCAL_LINE_SUFFIX_RE = new RegExp(`(${LINE_SUFFIX_SOURCE})$`, "i");

/** Expands a leading `~/` against `home`, returning `null` for bare `~` or `~user/...`. */
export function expandHomeLocalPath(input: string, home: string): string | null {
  if (!input.startsWith("~/")) return input.startsWith("~") ? null : input;
  if (input.length <= 2) return null;
  const base = home.replace(/\/+$/, "");
  return `${base}/${input.slice(2)}`;
}

// Known source, document, and media extensions for relative path heuristics.
const KNOWN_FILE_EXTENSIONS = new Set([
  "astro", "avif", "bash", "bmp", "c", "cc", "cjs", "cpp", "cs", "css", "csv", "cts", "cxx",
  "doc", "docx", "env", "fish", "gif", "go", "gql", "gradle", "graphql", "h", "heic", "hpp",
  "htm", "html", "ini", "java", "jpeg", "jpg", "js", "json", "jsonc", "jsonl", "jsx", "key",
  "kt", "kts", "less", "lock", "log", "lua", "md", "mdx", "mjs", "mts", "numbers", "odp", "ods",
  "odt", "pages", "pdf", "php", "png", "pptx", "ppt", "proto", "py", "rb", "rs", "rst", "rtf",
  "sass", "scss", "sh", "sql", "svelte", "svg", "swift", "tex", "tif", "tiff", "toml", "ts",
  "tsv", "tsx", "txt", "vue", "webp", "xls", "xlsx", "xml", "yaml", "yml", "zsh",
]);

const KNOWN_EXT_PATTERN = [...KNOWN_FILE_EXTENSIONS].join("|");

// CJK, fullwidth, and typographic punctuation ends bare URLs and prose paths.
const CJK_BOUNDARY =
  "\u2018\u2019\u201C\u201D\u2026\u3000-\u3003\u3008-\u3011\u3014-\u301F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65";

// Korean particles and copulas (escaped so public sources stay ASCII-clean).
const KOREAN_PARTICLE =
  "(?:\uC5D0\uC11C|\uC5D0\uAC8C|\uD55C\uD14C|\uC73C\uB85C|\uBD80\uD130|\uAE4C\uC9C0|\uCC98\uB7FC|\uBCF4\uB2E4|\uC774\uB098|\uC740|\uB294|\uC774|\uAC00|\uC744|\uB97C|\uC5D0|\uB85C|\uC640|\uACFC|\uC758|\uB3C4|\uB9CC)";
const KOREAN_ENDING = `(?:${KOREAN_PARTICLE}{1,3}(?:\uC785\uB2C8\uB2E4|\uC774\uB2E4)?|\uC785\uB2C8\uB2E4|\uC774\uB2E4)`;
// Match particle after either a known file extension (with optional line suffix) or an ASCII path/URL end.
const KOREAN_EXT_ENDING_RE = new RegExp(
  `^(.+?\\.(?:${KNOWN_EXT_PATTERN})(?:${LINE_SUFFIX_SOURCE})?)(${KOREAN_ENDING})$`,
  "i",
);
const KOREAN_ASCII_ENDING_RE = new RegExp(`^(.+[A-Za-z0-9_/-])(${KOREAN_ENDING})$`);

const URL_CHAR = `[^\\s<>()"'\`${CJK_BOUNDARY}]`;
const PATH_CHAR = `[^\\s<>()"'\`\\[\\]${CJK_BOUNDARY}]`;
const URL_GROUP = `\\(${URL_CHAR}*\\)`;
const BARE_URL_SOURCE = `https?:\\/\\/(?:${URL_CHAR}|${URL_GROUP})*(?:[^\\s<>()"'\`.,;:!?${CJK_BOUNDARY}]|${URL_GROUP})`;
const BARE_FILE_URL_SOURCE = `file:\\/\\/(?:localhost)?\\/(?!\\/)${PATH_CHAR}+`;
const BARE_SANDBOX_SOURCE = `sandbox:\\/(?!\\/)${PATH_CHAR}+`;
const BARE_ABS_PATH_SOURCE = `\\/(?:Users|Volumes|private|tmp|var|home|opt|Applications|Library|System|usr|etc)\\/${PATH_CHAR}+`;
const BARE_HOME_PATH_SOURCE = `~\\/${PATH_CHAR}+`;
const BARE_REL_PATH_SOURCE = `(?:\\.{1,2}\\/|[A-Za-z0-9_@-][A-Za-z0-9_.@-]*\\/)${PATH_CHAR}+`;

const BARE_WITH_REL_RE = new RegExp(
  `(${BARE_URL_SOURCE}|${BARE_FILE_URL_SOURCE}|${BARE_SANDBOX_SOURCE}|(?<![a-zA-Z0-9_@.%+~:/\\\\-])(?:${BARE_ABS_PATH_SOURCE}|${BARE_HOME_PATH_SOURCE}|${BARE_REL_PATH_SOURCE}))`,
  "gi",
);

const BARE_ABS_ONLY_RE = new RegExp(
  `(${BARE_URL_SOURCE}|${BARE_FILE_URL_SOURCE}|${BARE_SANDBOX_SOURCE}|(?<![a-zA-Z0-9_@.%+~:/\\\\-])(?:${BARE_ABS_PATH_SOURCE}|${BARE_HOME_PATH_SOURCE}))`,
  "gi",
);

const TRAILING_PUNCT_CHARS = new Set([".", ",", ";", ":", "!", "?"]);

function unwrapAngleBrackets(rawHref: string): { value: string; bracketed: boolean } {
  const raw = rawHref.trim();
  if (raw.startsWith("<") && raw.endsWith(">")) {
    return { value: raw.slice(1, -1), bracketed: true };
  }
  return { value: raw, bracketed: false };
}

function parseLocalFileUrl(rawHref: string): string | null {
  const { value: trimmed } = unwrapAngleBrackets(rawHref);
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

function parseSandboxLocalPath(rawHref: string): string | null {
  const { value: trimmed, bracketed } = unwrapAngleBrackets(rawHref);
  if (/[\\\x00-\x1f]/.test(trimmed) || (!bracketed && /\s/.test(trimmed))) return null;
  const match = SANDBOX_PATH_RE.exec(trimmed);
  if (!match) return null;
  const path = match[1]!;
  return LOCAL_PATH_RE.test(path) ? path : null;
}

function hasKnownExtension(pathWithoutLine: string): boolean {
  const base = pathWithoutLine.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return KNOWN_FILE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function isDomainLikeSegment(segment: string): boolean {
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(segment);
}

function resolveRelativeToCwd(rawPath: string, cwd: string, explicitLink: boolean): string | null {
  if (!cwd || !LOCAL_PATH_RE.test(cwd) || /[\\\x00-\x1f?]/.test(rawPath)) return null;
  if (rawPath.startsWith("/") || rawPath.startsWith("#") || rawPath.startsWith("~") || rawPath.includes("://")) {
    return null;
  }
  // Reject percent-encoded dots, slashes, backslashes, and control characters as defence in depth.
  if (/%(?:0[0-9a-f]|1[0-9a-f]|2e|2f|5c)/i.test(rawPath)) return null;

  const lineMatch = LOCAL_LINE_SUFFIX_RE.exec(rawPath);
  const lineSuffix = lineMatch ? lineMatch[1]! : "";
  const pathPart = lineMatch ? rawPath.slice(0, -lineSuffix.length) : rawPath;
  if (!pathPart || pathPart.includes(":") || pathPart.includes("#")) return null;

  const segments = pathPart.split("/");
  const firstSegment = segments[0] ?? "";
  if (segments.length > 1 && isDomainLikeSegment(firstSegment)) return null;
  if (!explicitLink && !hasKnownExtension(pathPart)) return null;

  const root = cwd.replace(/\/+$/, "");
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  if (resolved.length === 0) return null;
  return `${root}/${resolved.join("/")}${lineSuffix}`;
}

function stripTrailingPunctLinear(input: string): { core: string; trailing: string } {
  let end = input.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.has(input[end - 1]!)) {
    end -= 1;
  }
  return { core: input.slice(0, end), trailing: input.slice(end) };
}

function stripUnbalancedBrackets(input: string): { core: string; trailing: string } {
  let core = input;
  let trailing = "";
  while (core.endsWith("]")) {
    const opens = (core.match(/\[/g) ?? []).length;
    const closes = (core.match(/\]/g) ?? []).length;
    if (closes > opens) {
      trailing = "]" + trailing;
      core = core.slice(0, -1);
    } else {
      break;
    }
  }
  return { core, trailing };
}

function splitTrailingPunctAndParticle(raw: string, isUrl = false): { core: string; trailing: string } {
  let trailing = "";
  let core = raw;

  if (isUrl) {
    const unbracketed = stripUnbalancedBrackets(core);
    core = unbracketed.core;
    trailing = unbracketed.trailing + trailing;
  }

  const punct = stripTrailingPunctLinear(core);
  core = punct.core;
  trailing = punct.trailing + trailing;

  const korean = KOREAN_EXT_ENDING_RE.exec(core) ?? KOREAN_ASCII_ENDING_RE.exec(core);
  if (korean) {
    core = korean[1]!;
    trailing = korean[2]! + trailing;
  }

  return { core, trailing };
}

function pushText(tokens: InlineToken[], value: string): void {
  if (!value) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.kind === "text") {
    prev.value += value;
  } else {
    tokens.push({ kind: "text", value });
  }
}

function resolveLocalHref(hrefRaw: string, options: ParseInlineOptions | undefined, explicitLink: boolean): string | null {
  const { value: unwrapped, bracketed } = unwrapAngleBrackets(hrefRaw);
  const safeHref = sanitizeMarkdownHref(hrefRaw);
  return (
    (safeHref && LOCAL_PATH_RE.test(safeHref) ? safeHref : null) ??
    parseLocalFileUrl(hrefRaw) ??
    parseSandboxLocalPath(hrefRaw) ??
    ((bracketed ? HOME_PATH_RE : HOME_PATH_NO_SPACE_RE).test(unwrapped) ? unwrapped : null) ??
    (options?.cwd ? resolveRelativeToCwd(unwrapped, options.cwd, explicitLink) : null)
  );
}

function parseBareTextTokens(
  text: string,
  options: ParseInlineOptions | undefined,
  allowBareRelative: boolean,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  const cwd = options?.cwd;
  const re = allowBareRelative && cwd ? BARE_WITH_REL_RE : BARE_ABS_ONLY_RE;
  re.lastIndex = 0;

  let lastIndex = 0;
  for (const match of text.matchAll(re)) {
    const idx = match.index ?? 0;
    const raw = match[0];
    if (idx > lastIndex) {
      pushText(tokens, text.slice(lastIndex, idx));
    }

    if (/^https?:\/\//i.test(raw)) {
      const { core, trailing } = splitTrailingPunctAndParticle(raw, true);
      const safe = sanitizeMarkdownHref(core);
      if (safe) {
        tokens.push({ kind: "link", label: core, href: safe });
        pushText(tokens, trailing);
      } else {
        pushText(tokens, raw);
      }
    } else {
      const { core, trailing } = splitTrailingPunctAndParticle(raw);
      const localPath = resolveLocalHref(core, allowBareRelative ? options : undefined, false);
      if (localPath) {
        tokens.push({ kind: "local", label: core, path: localPath });
        pushText(tokens, trailing);
      } else {
        pushText(tokens, raw);
      }
    }

    lastIndex = idx + raw.length;
  }

  if (lastIndex < text.length) {
    pushText(tokens, text.slice(lastIndex));
  }
  return tokens;
}

export function sanitizeMarkdownHref(rawHref: string): string | null {
  const { value: trimmed } = unwrapAngleBrackets(rawHref);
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

/**
 * Recognizes clickable URLs and local file paths inside an inline code span
 * while leaving literal Markdown syntax examples (e.g. `[docs](https://...)`) untouched.
 */
export function parseCodeSpanTokens(code: string, options?: ParseInlineOptions): InlineToken[] {
  if (!code || code.includes("](")) {
    return [{ kind: "text", value: code }];
  }

  const trimmed = code.trim();
  if (trimmed && !/[<>\\\x00-\x1f]/.test(trimmed)) {
    if (!/\s/.test(trimmed)) {
      if (/^https?:\/\//i.test(trimmed)) {
        const { core, trailing } = splitTrailingPunctAndParticle(trimmed, true);
        const safe = sanitizeMarkdownHref(core);
        if (safe) {
          const out: InlineToken[] = [{ kind: "link", label: core, href: safe }];
          pushText(out, trailing);
          return out;
        }
      }
      const { core, trailing } = splitTrailingPunctAndParticle(trimmed);
      const localPath = resolveLocalHref(core, options, false);
      if (localPath) {
        const out: InlineToken[] = [{ kind: "local", label: core, path: localPath }];
        pushText(out, trailing);
        return out;
      }
    } else if (
      LOCAL_PATH_RE.test(trimmed) ||
      HOME_PATH_RE.test(trimmed) ||
      /^file:\/\//i.test(trimmed) ||
      /^sandbox:\//i.test(trimmed)
    ) {
      // Whole-span local path with spaces (e.g. `/Users/dev/My Docs/a.html`).
      const wrapped = `<${trimmed}>`;
      const localPath = resolveLocalHref(wrapped, options, false);
      if (localPath) {
        return [{ kind: "local", label: code, path: localPath }];
      }
    }
  }

  return parseBareTextTokens(code, options, true);
}

export function parseInlineTokens(text: string, options?: ParseInlineOptions): InlineToken[] {
  const tokens: InlineToken[] = [];
  const pattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|!?\[([^\]\n]*)\]\((<[^<>\n]+>|[^)\s]+)\)|(?<!\*)\*[^*\n]+\*(?!\*))/g;

  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      for (const tok of parseBareTextTokens(text.slice(lastIndex, idx), options, true)) {
        if (tok.kind === "text") pushText(tokens, tok.value);
        else tokens.push(tok);
      }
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
      const localPath = resolveLocalHref(hrefRaw, options, true);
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
        pushText(tokens, label);
      }
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < text.length) {
    for (const tok of parseBareTextTokens(text.slice(lastIndex), options, true)) {
      if (tok.kind === "text") pushText(tokens, tok.value);
      else tokens.push(tok);
    }
  }
  return tokens;
}
