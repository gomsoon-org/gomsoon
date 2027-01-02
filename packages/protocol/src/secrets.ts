export type SecretKind = "private_key" | "api_key" | "bearer" | "env_secret" | "credential";

export interface SecretMatch {
  start: number;
  end: number;
  value: string;
  kind: SecretKind;
  lineCount: number;
}

export type TextSegment =
  | { kind: "text"; text: string }
  | { kind: "secret"; id: string; match: SecretMatch };

export interface MaskSecretsOptions {
  revealedIds?: ReadonlySet<string>;
  idPrefix?: string;
}

export const REDACTED_PLACEHOLDER = "[REDACTED]";

// Matches complete PEM private key blocks OR truncated/streaming blocks that start with BEGIN PRIVATE KEY.
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----|(?:[ \t]*\r?\n[A-Za-z0-9+/=_-]{16,}[ \t]*)+)/g;

const PREFIXED_TOKEN_RE =
  /\b(?:sk-(?:proj-[A-Za-z0-9_-]{10,}|ant-[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]{16,})|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

const BEARER_RE = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{12,})/gi;

const URL_USERINFO_RE =
  /\b(?:https?|postgres(?:ql)?|mysql|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp|sftp):\/\/[^/\s:@]+:([^/\s@]+)@/gi;

// Bounded key prefix ({0,48}) anchored to token boundary to guarantee linear-time matching (no ReDoS).
// Supports bare keys (API_KEY=, TOKEN=, PASSWORD=), prefixed keys (*_API_KEY), and escaped JSON (\"TOKEN\":\"...\").
const SENSITIVE_ASSIGNMENT_RE =
  /(?:^|[\s"'{\[,;(])\\?["']?((?:[A-Za-z_][A-Za-z0-9_.-]{0,48})?(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|API_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|SIGNING_KEY))\\?["']?\s*(?:=|:)\s*(?:\\?"([^"\\\r\n]{8,})\\?"|'([^'\r\n]{8,})'|([^\s"'`,;(){}\[\]\\]{8,}))/gi;

// Captures generic assignments for high-entropy credential detection (linear-time bounded key).
const GENERIC_ASSIGNMENT_RE =
  /(?:^|[\s"'{\[,;(])\\?["']?([A-Za-z_][A-Za-z0-9_.-]{2,48})\\?["']?\s*(?:=|:)\s*(?:\\?"([^"\\\r\n]{20,256})\\?"|'([^'\r\n]{20,256})'|([^\s"'`,;(){}\[\]\\]{20,256}))/g;

const SAFE_KEY_RE =
  /^(?:SSH_AUTH_SOCK|PATH|HOME|PWD|USER|SHELL|TERM|LANG|LC_ALL|NODE_ENV|URL|URI|HOST|HOSTNAME|ORIGIN|ENDPOINT|BASE_URL|API_URL|INTEGRITY|SHASUM|CHECKSUM)$/i;
const SAFE_VALUE_RE =
  /^(?:true|false|null|undefined|none|empty|changeme|placeholder|example|dummy|sample|test|redacted|\[redacted\]|\*{3,}|•{3,}|x{4,}|0{6,}|<[^>]+>|\$\{[^}\s]*\}?|\$[A-Za-z_][A-Za-z0-9_]*)$/i;
const PLACEHOLDER_SUBSTRING_RE = /^(?:your[_-]|my[_-]|example[_-]|placeholder[_-]|fake[_-]|replace[_-])/i;
const PURE_HEX_RE = /^[0-9a-fA-F]{16,}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Only treat paths as safe when they look like URLs or multi-segment file paths (e.g. /usr/bin/foo, ./a/b).
const URL_OR_PATH_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/[^/\s]+\/|\.\.?\/|[A-Za-z]:\\)/i;
// Code expressions like process.env.TOKEN, config.accessToken, obj.method(), or lockfile SRI hashes (sha512-...).
const CODE_EXPR_OR_SRI_RE =
  /^(?:(?:process\.env|import\.meta\.env|config|env|opts|options|props|state|this|self)\.[A-Za-z0-9_.$]+|[a-z_$][A-Za-z0-9_$]*\.[a-z_$][A-Za-z0-9_$.]*|sha(?:256|384|512)-[A-Za-z0-9+/=]{20,})$/;

function shannonEntropy(value: string): number {
  if (!value.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function charClasses(value: string): number {
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[^A-Za-z0-9]/.test(value)) classes++;
  return classes;
}

function isPlaceholderOrSafeValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (SAFE_VALUE_RE.test(trimmed)) return true;
  if (PLACEHOLDER_SUBSTRING_RE.test(trimmed)) return true;
  if (URL_OR_PATH_RE.test(trimmed)) return true;
  if (CODE_EXPR_OR_SRI_RE.test(trimmed)) return true;
  if (UUID_RE.test(trimmed)) return true;
  // Repeated single character (e.g., "aaaaaaaaaaaa")
  if (/^(.)\1{5,}$/.test(trimmed)) return true;
  return false;
}

function isLikelyPrefixedToken(token: string): boolean {
  // Generic sk-... tokens must not be plain lowercase hyphenated CSS classes like "sk-loading-spinner-box".
  if (token.startsWith("sk-") && !token.startsWith("sk-proj-") && !token.startsWith("sk-ant-")) {
    const body = token.slice(3);
    if (!/[0-9]/.test(body) && !(/[A-Z]/.test(body) && /[a-z]/.test(body))) {
      return false;
    }
  }
  return true;
}

function isHighEntropySecret(value: string): boolean {
  if (value.length < 20 || value.length > 256) return false;
  if (isPlaceholderOrSafeValue(value)) return false;
  if (PURE_HEX_RE.test(value)) return false;
  if (/\s/.test(value)) return false;
  // High-entropy tokens contain at least one digit and multiple character classes.
  if (!/[0-9]/.test(value)) return false;
  if (charClasses(value) < 2) return false;
  return shannonEntropy(value) >= 3.5;
}

function countLines(value: string): number {
  let count = 1;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 10) count++;
  }
  return count;
}

function addRegexMatches(
  text: string,
  re: RegExp,
  kind: SecretKind,
  out: SecretMatch[],
  extractGroup?: (m: RegExpExecArray) => { value: string; offset: number } | null,
): void {
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (extractGroup) {
      const extracted = extractGroup(match);
      if (!extracted) continue;
      const start = match.index + extracted.offset;
      const end = start + extracted.value.length;
      out.push({
        start,
        end,
        value: extracted.value,
        kind,
        lineCount: countLines(extracted.value),
      });
    } else {
      out.push({
        start: match.index,
        end: match.index + match[0].length,
        value: match[0],
        kind,
        lineCount: countLines(match[0]),
      });
    }
  }
}

export function detectSecrets(text: string): SecretMatch[] {
  if (!text) return [];
  const raw: SecretMatch[] = [];

  addRegexMatches(text, PRIVATE_KEY_RE, "private_key", raw);
  addRegexMatches(text, PREFIXED_TOKEN_RE, "api_key", raw, (m) =>
    isLikelyPrefixedToken(m[0]) ? { value: m[0], offset: 0 } : null,
  );

  addRegexMatches(text, BEARER_RE, "bearer", raw, (m) => {
    const token = m[1];
    if (!token || isPlaceholderOrSafeValue(token)) return null;
    const offset = m[0].lastIndexOf(token);
    return offset >= 0 ? { value: token, offset } : null;
  });

  addRegexMatches(text, URL_USERINFO_RE, "credential", raw, (m) => {
    const password = m[1];
    if (!password || isPlaceholderOrSafeValue(password)) return null;
    const offset = m[0].lastIndexOf(password);
    return offset >= 0 ? { value: password, offset } : null;
  });

  addRegexMatches(text, SENSITIVE_ASSIGNMENT_RE, "env_secret", raw, (m) => {
    const key = m[1] ?? "";
    if (SAFE_KEY_RE.test(key)) return null;
    const unquoted = m[4];
    const val = m[2] ?? m[3] ?? unquoted;
    if (!val || isPlaceholderOrSafeValue(val)) return null;
    const offset = m[0].lastIndexOf(val);
    if (offset < 0) return null;
    // Skip unquoted function calls like `const accessToken = getAccessToken();`
    if (unquoted && text[m.index + offset + val.length] === "(") return null;
    return { value: val, offset };
  });

  addRegexMatches(text, GENERIC_ASSIGNMENT_RE, "credential", raw, (m) => {
    const key = m[1] ?? "";
    if (SAFE_KEY_RE.test(key)) return null;
    const unquoted = m[4];
    const val = m[2] ?? m[3] ?? unquoted;
    if (!val || !isHighEntropySecret(val)) return null;
    const offset = m[0].lastIndexOf(val);
    if (offset < 0) return null;
    if (unquoted && text[m.index + offset + val.length] === "(") return null;
    return { value: val, offset };
  });

  if (raw.length <= 1) return raw;

  // Sort by earliest start, then longest span first so wider matches (like PEM blocks) win overlaps.
  raw.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: SecretMatch[] = [];
  let cursor = -1;
  for (const item of raw) {
    if (item.start < cursor) continue;
    merged.push(item);
    cursor = item.end;
  }
  return merged;
}

export function segmentSecrets(text: string, idPrefix = "s"): TextSegment[] {
  const matches = detectSecrets(text);
  if (matches.length === 0) {
    return text ? [{ kind: "text", text }] : [];
  }
  const segments: TextSegment[] = [];
  let pos = 0;
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!;
    if (match.start > pos) {
      segments.push({ kind: "text", text: text.slice(pos, match.start) });
    }
    segments.push({
      kind: "secret",
      id: `${idPrefix}:${match.start}:${match.end}`,
      match,
    });
    pos = match.end;
  }
  if (pos < text.length) {
    segments.push({ kind: "text", text: text.slice(pos) });
  }
  return segments;
}

export function defaultSecretPlaceholder(match: SecretMatch): string {
  return match.kind === "private_key"
    ? `[REDACTED PRIVATE KEY (${match.lineCount} lines)]`
    : REDACTED_PLACEHOLDER;
}

export function maskSecrets(text: string, options: MaskSecretsOptions = {}): string {
  if (!text) return text;
  const segments = segmentSecrets(text, options.idPrefix ?? "s");
  if (segments.length === 1 && segments[0]!.kind === "text") return text;
  const revealed = options.revealedIds;
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "text") {
      out += seg.text;
    } else if (revealed?.has(seg.id)) {
      out += seg.match.value;
    } else {
      out += defaultSecretPlaceholder(seg.match);
    }
  }
  return out;
}
