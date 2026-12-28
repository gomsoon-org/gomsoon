import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink as nodeSymlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import path, { basename, isAbsolute, join, resolve } from "node:path";
import {
  ACCOUNT_ID_PATTERN,
  PROVIDER_IDS,
  isSensitiveEnvEntry,
  type ProviderId,
} from "@gomsoon/protocol";
import { isRecord } from "../providers/launch-config.js";
import { isAmbientStrippedEnvKey } from "./env-hygiene.js";

export interface AccountRoots {
  homeDir: string;
  claudeDir: string;
  codexDir: string;
  geminiDir: string;
  agentsDir: string;
}

export function resolveAccountRoots(overrides?: Partial<AccountRoots>): AccountRoots {
  const home = overrides?.homeDir ?? homedir();
  return {
    homeDir: home,
    claudeDir: overrides?.claudeDir ?? join(home, ".claude"),
    codexDir: overrides?.codexDir ?? join(home, ".codex"),
    geminiDir: overrides?.geminiDir ?? join(home, ".gemini"),
    agentsDir: overrides?.agentsDir ?? join(home, ".agents"),
  };
}

export const CLAUDE_STATIC_ALLOWLIST = [
  "CLAUDE.md",
  "rules",
  "commands",
  "agents",
  "hooks",
  "keybindings.json",
  "themes",
  "output-styles",
  "workflows",
  "references",
  "skills",
] as const;

export const CODEX_STATIC_ALLOWLIST = [
  "AGENTS.md",
  "AGENTS.override.md",
  "rules",
  "agents",
  "skills",
  "hooks.json",
  "keybindings.json",
] as const;

export const GEMINI_STATIC_ALLOWLIST = [
  "GEMINI.md",
  "skills",
  "commands",
  "agents",
  "policies",
  "keybindings.json",
] as const;

// Writable trust-state JSON files are copied (not symlinked) into isolated Gemini dirs
// so isolated accounts cannot mutate the host profile's trust decisions.
const GEMINI_COPIED_NON_AUTH_FILES = [
  "trustedFolders.json",
  "trusted_hooks.json",
] as const;

export type StaticEntryStatus =
  | "linked"
  | "already_linked"
  | "missing_source"
  | "kept_existing";

export interface StaticEntryResult {
  entry: string;
  status: StaticEntryStatus;
}

const SYMLINK_DENIED_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"]);

export class SymlinkUnavailableError extends Error {
  constructor(options: { entry: string; cause: unknown }) {
    super(
      `Cannot link "${options.entry}": this system does not allow creating symbolic links.`,
      { cause: options.cause },
    );
    this.name = "SymlinkUnavailableError";
  }
}

async function statIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Expected a real account directory, refusing symlink or non-directory");
  }
  await chmod(dirPath, 0o700);
}

export function assertValidAccountId(accountId: string): void {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error(`Invalid account ID '${accountId}': must match ${ACCOUNT_ID_PATTERN}`);
  }
}

export function getIsolatedAccountPath(
  accountsRoot: string,
  provider: ProviderId,
  accountId: string,
): string {
  assertValidAccountId(accountId);
  return join(resolve(accountsRoot), provider, accountId);
}

export async function ensureIsolatedAccountDir(
  accountsRoot: string,
  provider: ProviderId,
  accountId: string,
): Promise<string> {
  assertValidAccountId(accountId);
  const absRoot = resolve(accountsRoot);
  await ensurePrivateDir(absRoot);
  const realRoot = await realpath(absRoot);

  const providerDir = join(realRoot, provider);
  await ensurePrivateDir(providerDir);

  const accountDir = join(providerDir, accountId);
  const existing = await statIfPresent(accountDir);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error("Isolated account directory must not be a symlink");
    }
    if (!existing.isDirectory()) {
      throw new Error("Isolated account path exists and is not a directory");
    }
    await chmod(accountDir, 0o700);
  } else {
    try {
      await mkdir(accountDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const raced = await lstat(accountDir);
      if (raced.isSymbolicLink() || !raced.isDirectory()) {
        throw new Error("Isolated account directory must not be a symlink");
      }
    }
    await chmod(accountDir, 0o700);
  }

  const realAccountDir = await realpath(accountDir);
  if (!isAbsolute(realAccountDir)) {
    throw new Error("Isolated account directory is not absolute");
  }
  const rel = path.relative(providerDir, realAccountDir);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Isolated account directory escapes provider root");
  }

  return realAccountDir;
}

/**
 * Link read-mostly entries from `sourceDir` into `targetDir`.
 * Never links outside `entries`, and never overwrites an existing non-matching file/dir at target.
 */
export async function linkStaticEntries(options: {
  sourceDir: string;
  targetDir: string;
  entries: readonly string[];
  symlink?: typeof nodeSymlink;
}): Promise<StaticEntryResult[]> {
  const { sourceDir, targetDir, symlink = nodeSymlink } = options;
  for (const entry of options.entries) {
    if (!entry || entry === "." || entry === ".." || entry !== basename(entry)) {
      throw new Error(`Static entry "${entry}" must be a single file or directory name.`);
    }
  }

  const results: StaticEntryResult[] = [];
  for (const entry of options.entries) {
    const source = join(sourceDir, entry);
    const destination = join(targetDir, entry);
    const existing = await statIfPresent(destination);
    if (existing) {
      const isOurLink = existing.isSymbolicLink() && (await readlink(destination)) === source;
      results.push({ entry, status: isOurLink ? "already_linked" : "kept_existing" });
      continue;
    }
    const sourceStat = await statIfPresent(source);
    if (!sourceStat) {
      results.push({ entry, status: "missing_source" });
      continue;
    }
    let isDir = sourceStat.isDirectory();
    if (sourceStat.isSymbolicLink()) {
      try {
        isDir = (await stat(source)).isDirectory();
      } catch {
        // Broken symlink target: keep file link type.
      }
    }
    try {
      await symlink(source, destination, isDir ? "junction" : "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") {
        const raced = await statIfPresent(destination);
        const isOurLink =
          Boolean(raced?.isSymbolicLink()) && (await readlink(destination).catch(() => "")) === source;
        results.push({ entry, status: isOurLink ? "already_linked" : "kept_existing" });
        continue;
      }
      if (SYMLINK_DENIED_CODES.has(code)) {
        throw new SymlinkUnavailableError({ entry, cause: error });
      }
      throw error;
    }
    results.push({ entry, status: "linked" });
  }
  return results;
}

export async function writeTextAtomicDurable(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    const fh = await open(tempPath, "wx", mode);
    try {
      await fh.writeFile(content, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await chmod(tempPath, mode);
    await rename(tempPath, filePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

const ALL_PROVIDER_HOME_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE",
]);

function isBlockedCrossVendorEnvKey(key: string): boolean {
  if (ALL_PROVIDER_HOME_ENV_KEYS.has(key)) return true;
  return PROVIDER_IDS.some((vendor) => isAmbientStrippedEnvKey(vendor, key));
}

const CLAUDE_STRIPPED_TOP_KEYS = new Set([
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
  "forceLoginMethod",
  "forceLoginOrgUUID",
]);

const SENSITIVE_HEADER_KEYS = new Set(["cookie", "set-cookie", "authorization", "proxy-authorization"]);
const SENSITIVE_QUERY_PARAM_RE = /(?:key|token|secret|auth|password|passwd|sig|signature|credential)/i;

function isSensitiveUrlString(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return true;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k) || isSensitiveEnvEntry(k, v)) {
        return true;
      }
    }
    return false;
  } catch {
    return isSensitiveEnvEntry("url", raw);
  }
}

const SECRET_QUERY = /[?&][^=&]*(?:key|token|secret|auth|password|sig)[^=&]*=/i;

/** A secret in the arguments cannot be cut out without breaking the server. */
export function hasSecretArgument(server: unknown): boolean {
  if (!isRecord(server) || !Array.isArray(server["args"])) return false;
  const args = server["args"].map(String);
  return args.some((arg, index) => {
    const flag = /^--?([\w-]+)(?:=(.*))?$/.exec(arg);
    if (!flag) return SECRET_QUERY.test(arg) || isSensitiveEnvEntry("argument", arg);
    const value = flag[2] ?? args[index + 1];
    if (value === undefined || value.startsWith("-")) return false;
    return SECRET_QUERY.test(value) || isSensitiveEnvEntry(flag[1]!.replaceAll("-", "_"), value);
  });
}

export function sanitizeMcpServersObject(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const sanitizedServers: Record<string, unknown> = {};
  for (const [serverName, serverCfg] of Object.entries(raw)) {
    if (!isRecord(serverCfg)) {
      sanitizedServers[serverName] = serverCfg;
      continue;
    }
    let droppedTransportUrl = false;
    const nextCfg: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(serverCfg)) {
      if (k === "oauth") {
        continue;
      }
      if ((k === "url" || k === "serverUrl" || k === "httpUrl" || k === "sseUrl") && typeof v === "string") {
        if (isSensitiveUrlString(v)) {
          droppedTransportUrl = true;
          continue;
        }
        nextCfg[k] = v;
        continue;
      }
      if (k === "env" && isRecord(v)) {
        const cleanEnv: Record<string, unknown> = {};
        for (const [mk, mv] of Object.entries(v)) {
          if (isBlockedCrossVendorEnvKey(mk)) continue;
          if (isSensitiveEnvEntry(mk, typeof mv === "string" ? mv : undefined)) continue;
          cleanEnv[mk] = mv;
        }
        if (Object.keys(cleanEnv).length > 0) {
          nextCfg[k] = cleanEnv;
        }
        continue;
      }
      if (k === "headers" && isRecord(v)) {
        const cleanHeaders: Record<string, unknown> = {};
        for (const [mk, mv] of Object.entries(v)) {
          if (SENSITIVE_HEADER_KEYS.has(mk.toLowerCase())) continue;
          if (isSensitiveEnvEntry(mk, typeof mv === "string" ? mv : undefined)) continue;
          cleanHeaders[mk] = mv;
        }
        if (Object.keys(cleanHeaders).length > 0) {
          nextCfg[k] = cleanHeaders;
        }
        continue;
      }
      nextCfg[k] = v;
    }
    const hasRemainingTransport =
      typeof nextCfg["command"] === "string" ||
      typeof nextCfg["url"] === "string" ||
      typeof nextCfg["serverUrl"] === "string" ||
      typeof nextCfg["httpUrl"] === "string" ||
      typeof nextCfg["sseUrl"] === "string";
    if (droppedTransportUrl && !hasRemainingTransport) {
      continue;
    }
    sanitizedServers[serverName] = nextCfg;
  }
  return sanitizedServers;
}

export function sanitizeClaudeSettingsObject(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (CLAUDE_STRIPPED_TOP_KEYS.has(key)) {
      continue;
    }
    if (key === "env" && isRecord(value)) {
      const sanitizedEnv: Record<string, unknown> = {};
      for (const [envKey, envVal] of Object.entries(value)) {
        if (isBlockedCrossVendorEnvKey(envKey)) continue;
        if (isSensitiveEnvEntry(envKey, typeof envVal === "string" ? envVal : undefined)) {
          continue;
        }
        sanitizedEnv[envKey] = envVal;
      }
      if (Object.keys(sanitizedEnv).length > 0) {
        result["env"] = sanitizedEnv;
      }
      continue;
    }
    if (key === "mcpServers") {
      const cleanMcp = sanitizeMcpServersObject(value);
      if (cleanMcp && Object.keys(cleanMcp).length > 0) {
        result["mcpServers"] = cleanMcp;
      }
      continue;
    }
    result[key] = value;
  }
  return result;
}

// Fail-closed, parser-level Codex TOML sanitizer:
// Handles UTF-8 BOM, basic/literal/multiline strings (including 4-5 trailing quotes),
// Unicode key/value escapes (\uXXXX / \UXXXXXXXX with scalar validation), dotted keys,
// nested/multiline inline tables, arrays of inline tables, forbidden table headers,
// and sensitive env/http_headers/query_params/url entries.
const CODEX_PINNED_PREAMBLE = [
  'cli_auth_credentials_store = "file"',
  'mcp_oauth_credentials_store = "file"',
].join("\n");

const CODEX_FORBIDDEN_TOML_KEYS = new Set([
  "sqlite_home",
  "cli_auth_credentials_store",
  "mcp_oauth_credentials_store",
  "openai_base_url",
  "chatgpt_base_url",
  "base_url",
  "env_key",
  "bearer_token_env_var",
  "env_http_headers",
  "env_vars",
  "profile",
  "model_provider",
  "forced_chatgpt_workspace_id",
  "forced_login_method",
  "experimental_bearer_token",
]);

function safeFromCodePoint(hex: string): string | null {
  const cp = parseInt(hex, 16);
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return null;
  }
  return String.fromCodePoint(cp);
}

function decodeTomlBasicString(rawInner: string): string | null {
  let out = "";
  let i = 0;
  while (i < rawInner.length) {
    const ch = rawInner[i]!;
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    const next = rawInner[i + 1];
    if (next === undefined) return null;
    if (next === "u") {
      const hex = rawInner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      const decoded = safeFromCodePoint(hex);
      if (decoded === null) return null;
      out += decoded;
      i += 6;
    } else if (next === "U") {
      const hex = rawInner.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const decoded = safeFromCodePoint(hex);
      if (decoded === null) return null;
      out += decoded;
      i += 10;
    } else {
      switch (next) {
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case '"':
        case "\\":
          out += next;
          break;
        case "\n":
        case "\r":
        case " ":
        case "\t":
          // Line-ending backslash in multiline basic string: skip whitespace/newlines.
          i += 1;
          while (
            i < rawInner.length &&
            (rawInner[i] === " " ||
              rawInner[i] === "\t" ||
              rawInner[i] === "\r" ||
              rawInner[i] === "\n")
          ) {
            i += 1;
          }
          continue;
        default:
          return null;
      }
      i += 2;
    }
  }
  return out;
}

function decodeTomlStringLiteral(rawValue: string): string | null {
  if (rawValue.startsWith('"""') && rawValue.endsWith('"""') && rawValue.length >= 6) {
    return decodeTomlBasicString(rawValue.slice(3, -3));
  }
  if (rawValue.startsWith("'''") && rawValue.endsWith("'''") && rawValue.length >= 6) {
    return rawValue.slice(3, -3);
  }
  if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
    return decodeTomlBasicString(rawValue.slice(1, -1));
  }
  if (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) {
    return rawValue.slice(1, -1);
  }
  return rawValue;
}

function parseTomlKeyPath(raw: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = raw.length;

  const skipWs = () => {
    while (i < len && (raw[i] === " " || raw[i] === "\t")) i += 1;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = raw[i];
    if (ch === '"') {
      i += 1;
      let inner = "";
      let closed = false;
      while (i < len) {
        const c = raw[i]!;
        if (c === "\\" && i + 1 < len) {
          inner += c + raw[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        inner += c;
        i += 1;
      }
      if (!closed) return null;
      const decoded = decodeTomlBasicString(inner);
      if (decoded === null) return null;
      segments.push(decoded);
    } else if (ch === "'") {
      i += 1;
      let inner = "";
      let closed = false;
      while (i < len) {
        const c = raw[i]!;
        if (c === "'") {
          i += 1;
          closed = true;
          break;
        }
        inner += c;
        i += 1;
      }
      if (!closed) return null;
      segments.push(inner);
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(raw[i]!)) i += 1;
      if (i === start) return null;
      segments.push(raw.slice(start, i));
    }
    skipWs();
    if (i < len) {
      if (raw[i] !== ".") return null;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : null;
}

function isSensitiveTomlSection(sectionSegments: readonly string[]): boolean {
  const last = sectionSegments[sectionSegments.length - 1];
  return (
    last === "env" ||
    last === "http_headers" ||
    last === "headers" ||
    last === "query_params" ||
    last === "set"
  );
}

function skipTomlWsAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    break;
  }
  return i;
}

function consumeTomlStringEnd(src: string, start: number): number | null {
  const quote = src[start]!;
  const isMultiline = src.slice(start, start + 3) === quote.repeat(3);
  let i = start + (isMultiline ? 3 : 1);
  if (isMultiline) {
    while (i < src.length) {
      if (quote === '"' && src[i] === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (src[i] === quote) {
        let runEnd = i;
        while (runEnd < src.length && src[runEnd] === quote) runEnd += 1;
        const runLen = runEnd - i;
        // Per TOML 1.0, 3..5 consecutive quotes terminate a multiline string (1..2 inner quotes + 3 closing).
        if (runLen >= 3 && runLen <= 5) {
          return runEnd;
        }
        if (runLen > 5) {
          return null;
        }
        i = runEnd;
        continue;
      }
      i += 1;
    }
    return null;
  }
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\n" || ch === "\r") return null;
    if (quote === '"' && ch === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return null;
}

function consumeTomlValueEnd(src: string, start: number): number | null {
  let i = start;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  if (i >= src.length) return null;

  const ch = src[i]!;
  if (ch === '"' || ch === "'") {
    return consumeTomlStringEnd(src, i);
  }
  if (ch === "[" || ch === "{") {
    const stack: string[] = [ch === "[" ? "]" : "}"];
    i += 1;
    while (i < src.length && stack.length > 0) {
      const c = src[i]!;
      if (c === '"' || c === "'") {
        const end = consumeTomlStringEnd(src, i);
        if (end === null) return null;
        i = end;
        continue;
      }
      if (c === "#") {
        while (i < src.length && src[i] !== "\n") i += 1;
        continue;
      }
      if (c === "[") {
        stack.push("]");
      } else if (c === "{") {
        stack.push("}");
      } else if (c === "]" || c === "}") {
        if (stack[stack.length - 1] !== c) return null;
        stack.pop();
      }
      i += 1;
    }
    return stack.length === 0 ? i : null;
  }

  while (
    i < src.length &&
    src[i] !== "\n" &&
    src[i] !== "\r" &&
    src[i] !== "#" &&
    src[i] !== "," &&
    src[i] !== "}" &&
    src[i] !== "]"
  ) {
    i += 1;
  }
  return i;
}

function sanitizeTomlArray(rawArray: string, parentInSensitiveSection: boolean): string | null {
  if (!rawArray.startsWith("[") || !rawArray.endsWith("]")) return null;
  const inner = rawArray.slice(1, -1);
  const items: string[] = [];
  let i = 0;

  while (i < inner.length) {
    i = skipTomlWsAndComments(inner, i);
    if (i >= inner.length) break;
    if (inner[i] === ",") {
      i += 1;
      continue;
    }
    const valEnd = consumeTomlValueEnd(inner, i);
    if (valEnd === null) return null;
    const rawItem = inner.slice(i, valEnd).trim();
    i = valEnd;

    if (rawItem.startsWith("{")) {
      const cleaned = sanitizeTomlInlineTable(rawItem, parentInSensitiveSection);
      if (cleaned === null) return null;
      items.push(cleaned);
    } else if (rawItem.startsWith("[")) {
      const cleaned = sanitizeTomlArray(rawItem, parentInSensitiveSection);
      if (cleaned === null) return null;
      items.push(cleaned);
    } else {
      items.push(rawItem);
    }

    i = skipTomlWsAndComments(inner, i);
    if (i < inner.length && inner[i] === ",") {
      i += 1;
    }
  }

  return items.length > 0 ? `[ ${items.join(", ")} ]` : "[]";
}

const CODEX_URL_LEAF_KEYS = new Set(["url", "http_url", "sse_url", "endpoint"]);
const CODEX_MCP_TRANSPORT_KEYS = new Set(["command", "url", "http_url", "sse_url"]);

function shouldDropTomlLeaf(
  fullPath: readonly string[],
  keySegments: readonly string[],
  rawValue: string,
  parentInSensitiveSection: boolean,
): boolean {
  if (keySegments.some((seg) => CODEX_FORBIDDEN_TOML_KEYS.has(seg))) {
    return true;
  }
  const leafName = fullPath[fullPath.length - 1] ?? "";
  const decodedValue = decodeTomlStringLiteral(rawValue) ?? rawValue;
  if (CODEX_URL_LEAF_KEYS.has(leafName) && isSensitiveUrlString(decodedValue)) {
    return true;
  }
  if (parentInSensitiveSection || isSensitiveTomlSection(fullPath.slice(0, -1))) {
    if (SENSITIVE_HEADER_KEYS.has(leafName.toLowerCase())) return true;
    if (isBlockedCrossVendorEnvKey(leafName)) return true;
    if (isSensitiveEnvEntry(leafName, decodedValue)) return true;
  }
  return false;
}

function sanitizeTomlInlineTable(
  rawTable: string,
  parentInSensitiveSection: boolean,
): string | null {
  if (!rawTable.startsWith("{") || !rawTable.endsWith("}")) return null;
  const inner = rawTable.slice(1, -1);
  const keptPairs: string[] = [];
  let i = 0;

  while (i < inner.length) {
    i = skipTomlWsAndComments(inner, i);
    if (i >= inner.length) break;
    if (inner[i] === ",") {
      i += 1;
      continue;
    }

    const keyStart = i;
    let eqIdx = -1;
    while (i < inner.length) {
      const c = inner[i]!;
      if (c === '"' || c === "'") {
        const end = consumeTomlStringEnd(inner, i);
        if (end === null) return null;
        i = end;
        continue;
      }
      if (c === "=") {
        eqIdx = i;
        break;
      }
      i += 1;
    }
    if (eqIdx === -1) return null;

    const rawKey = inner.slice(keyStart, eqIdx).trim();
    const keySegments = parseTomlKeyPath(rawKey);
    if (!keySegments) return null;

    const valStart = eqIdx + 1;
    const valEnd = consumeTomlValueEnd(inner, valStart);
    if (valEnd === null) return null;

    const rawValue = inner.slice(valStart, valEnd).trim();
    i = valEnd;
    while (i < inner.length && (inner[i] === " " || inner[i] === "\t")) i += 1;
    if (i < inner.length && inner[i] === ",") {
      i += 1;
    }

    if (shouldDropTomlLeaf(keySegments, keySegments, rawValue, parentInSensitiveSection)) {
      continue;
    }

    if (rawValue.startsWith("{")) {
      const cleanedNested = sanitizeTomlInlineTable(
        rawValue,
        parentInSensitiveSection || isSensitiveTomlSection(keySegments),
      );
      if (cleanedNested === null) return null;
      keptPairs.push(`${rawKey} = ${cleanedNested}`);
    } else if (rawValue.startsWith("[")) {
      const cleanedArr = sanitizeTomlArray(
        rawValue,
        parentInSensitiveSection || isSensitiveTomlSection(keySegments),
      );
      if (cleanedArr === null) return null;
      keptPairs.push(`${rawKey} = ${cleanedArr}`);
    } else {
      keptPairs.push(`${rawKey} = ${rawValue}`);
    }
  }

  return keptPairs.length > 0 ? `{ ${keptPairs.join(", ")} }` : "{}";
}

export function sanitizeCodexConfigToml(rawTomlInput: string): string {
  const rawToml = rawTomlInput.startsWith("\uFEFF") ? rawTomlInput.slice(1) : rawTomlInput;
  const keptRecords: Array<{ section: string[]; line: string; mcpServerName?: string }> = [];
  const mcpServerDroppedTransportUrl = new Set<string>();
  const mcpServerHasTransport = new Set<string>();
  let currentSection: string[] = [];
  let skipCurrentSection = false;
  let i = 0;

  const getMcpServerName = (pathSegs: readonly string[]): string | undefined =>
    pathSegs[0] === "mcp_servers" && pathSegs.length >= 2 ? pathSegs[1] : undefined;

  while (i < rawToml.length) {
    i = skipTomlWsAndComments(rawToml, i);
    if (i >= rawToml.length) break;

    if (rawToml[i] === "[") {
      const isArrayTable = rawToml[i + 1] === "[";
      const headerStart = i;
      i += isArrayTable ? 2 : 1;
      const nameStart = i;
      let closed = false;
      while (i < rawToml.length) {
        const c = rawToml[i]!;
        if (c === '"' || c === "'") {
          const end = consumeTomlStringEnd(rawToml, i);
          if (end === null) return `${CODEX_PINNED_PREAMBLE}\n`;
          i = end;
          continue;
        }
        if (isArrayTable && rawToml.slice(i, i + 2) === "]]") {
          const sectionPath = parseTomlKeyPath(rawToml.slice(nameStart, i).trim());
          if (!sectionPath) return `${CODEX_PINNED_PREAMBLE}\n`;
          currentSection = sectionPath;
          i += 2;
          closed = true;
          break;
        }
        if (!isArrayTable && c === "]") {
          const sectionPath = parseTomlKeyPath(rawToml.slice(nameStart, i).trim());
          if (!sectionPath) return `${CODEX_PINNED_PREAMBLE}\n`;
          currentSection = sectionPath;
          i += 1;
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") {
          return `${CODEX_PINNED_PREAMBLE}\n`;
        }
        i += 1;
      }
      if (!closed) return `${CODEX_PINNED_PREAMBLE}\n`;
      skipCurrentSection = currentSection.some((seg) => CODEX_FORBIDDEN_TOML_KEYS.has(seg));
      if (!skipCurrentSection) {
        keptRecords.push({
          section: [...currentSection],
          line: rawToml.slice(headerStart, i).trim(),
          mcpServerName: getMcpServerName(currentSection),
        });
      }
      while (i < rawToml.length && rawToml[i] !== "\n") i += 1;
      continue;
    }

    const keyStart = i;
    let eqIdx = -1;
    while (i < rawToml.length) {
      const c = rawToml[i]!;
      if (c === '"' || c === "'") {
        const end = consumeTomlStringEnd(rawToml, i);
        if (end === null) return `${CODEX_PINNED_PREAMBLE}\n`;
        i = end;
        continue;
      }
      if (c === "=") {
        eqIdx = i;
        break;
      }
      if (c === "\n" || c === "\r") {
        return `${CODEX_PINNED_PREAMBLE}\n`;
      }
      i += 1;
    }
    if (eqIdx === -1) return `${CODEX_PINNED_PREAMBLE}\n`;

    const rawKey = rawToml.slice(keyStart, eqIdx).trim();
    const keySegments = parseTomlKeyPath(rawKey);
    if (!keySegments) return `${CODEX_PINNED_PREAMBLE}\n`;

    const valStart = eqIdx + 1;
    const valEnd = consumeTomlValueEnd(rawToml, valStart);
    if (valEnd === null) return `${CODEX_PINNED_PREAMBLE}\n`;

    const rawValue = rawToml.slice(valStart, valEnd).trim();
    i = valEnd;
    while (i < rawToml.length && (rawToml[i] === " " || rawToml[i] === "\t")) i += 1;
    if (i < rawToml.length && rawToml[i] === "#") {
      while (i < rawToml.length && rawToml[i] !== "\n") i += 1;
    }

    if (skipCurrentSection) {
      continue;
    }

    const fullPath = [...currentSection, ...keySegments];
    const mcpName = getMcpServerName(fullPath);
    const leafName = fullPath[fullPath.length - 1] ?? "";

    if (shouldDropTomlLeaf(fullPath, keySegments, rawValue, false)) {
      if (mcpName && fullPath.length === 3 && CODEX_MCP_TRANSPORT_KEYS.has(leafName)) {
        mcpServerDroppedTransportUrl.add(mcpName);
      }
      continue;
    }

    let renderedLine: string;
    if (rawValue.startsWith("{")) {
      const sanitizedTable = sanitizeTomlInlineTable(
        rawValue,
        isSensitiveTomlSection(fullPath),
      );
      if (sanitizedTable === null) return `${CODEX_PINNED_PREAMBLE}\n`;
      // If an inline `[mcp_servers]` entry `name = { url = "..." }` lost its transport, drop it.
      if (mcpName && fullPath.length === 2 && sanitizedTable === "{}") {
        mcpServerDroppedTransportUrl.add(mcpName);
        continue;
      }
      renderedLine = `${rawKey} = ${sanitizedTable}`;
    } else if (rawValue.startsWith("[")) {
      const sanitizedArr = sanitizeTomlArray(rawValue, isSensitiveTomlSection(fullPath));
      if (sanitizedArr === null) return `${CODEX_PINNED_PREAMBLE}\n`;
      renderedLine = `${rawKey} = ${sanitizedArr}`;
    } else {
      renderedLine = `${rawKey} = ${rawValue}`;
    }

    if (mcpName && fullPath.length === 3 && CODEX_MCP_TRANSPORT_KEYS.has(leafName)) {
      mcpServerHasTransport.add(mcpName);
    }

    keptRecords.push({
      section: [...currentSection],
      line: renderedLine,
      mcpServerName: mcpName,
    });
  }

  // Drop any `[mcp_servers.<name>]` (and subtables) whose transport URL was stripped as sensitive
  // and that has no remaining transport key, so Codex never fails startup with "invalid transport".
  const brokenMcpServers = new Set<string>();
  for (const name of mcpServerDroppedTransportUrl) {
    if (!mcpServerHasTransport.has(name)) {
      brokenMcpServers.add(name);
    }
  }

  const keptStatements = keptRecords
    .filter((rec) => !rec.mcpServerName || !brokenMcpServers.has(rec.mcpServerName))
    .map((rec) => rec.line);

  if (keptStatements.length === 0) {
    return `${CODEX_PINNED_PREAMBLE}\n`;
  }
  return `${CODEX_PINNED_PREAMBLE}\n${keptStatements.join("\n")}\n`;
}

export function sanitizeGeminiSettingsObject(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...source };
  delete result["selectedAuthType"];

  const existingSecurity = isRecord(source["security"]) ? { ...source["security"] } : {};
  const existingAuth = isRecord(existingSecurity["auth"])
    ? { ...existingSecurity["auth"] }
    : {};
  delete existingAuth["enforcedType"];
  delete existingAuth["useExternal"];
  existingAuth["selectedType"] = "oauth-personal";
  existingSecurity["auth"] = existingAuth;
  result["security"] = existingSecurity;

  if ("mcpServers" in result) {
    const cleanMcp = sanitizeMcpServersObject(result["mcpServers"]);
    if (cleanMcp && Object.keys(cleanMcp).length > 0) {
      result["mcpServers"] = cleanMcp;
    } else {
      delete result["mcpServers"];
    }
  }

  return result;
}

async function readJsonRecordIfPresent(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function syncIsolatedAccountConfig(options: {
  provider: ProviderId;
  isolatedDir: string;
  roots: AccountRoots;
}): Promise<void> {
  const { provider, isolatedDir, roots } = options;

  if (provider === "claude") {
    await linkStaticEntries({
      sourceDir: roots.claudeDir,
      targetDir: isolatedDir,
      entries: CLAUDE_STATIC_ALLOWLIST,
    });
    const baseSettings = await readJsonRecordIfPresent(join(roots.claudeDir, "settings.json"));
    if (baseSettings) {
      const sanitized = sanitizeClaudeSettingsObject(baseSettings);
      await writeTextAtomicDurable(
        join(isolatedDir, "settings.json"),
        `${JSON.stringify(sanitized, null, 2)}\n`,
        0o600,
      );
    }
    return;
  }

  if (provider === "codex") {
    await linkStaticEntries({
      sourceDir: roots.codexDir,
      targetDir: isolatedDir,
      entries: CODEX_STATIC_ALLOWLIST,
    });
    let baseToml = "";
    try {
      baseToml = await readFile(join(roots.codexDir, "config.toml"), "utf8");
    } catch {
      // Missing base config.toml is fine; still pin file credential store.
    }
    const sanitizedToml = sanitizeCodexConfigToml(baseToml);
    await writeTextAtomicDurable(join(isolatedDir, "config.toml"), sanitizedToml, 0o600);
    return;
  }

  if (provider === "antigravity") {
    const root = join(isolatedDir, ".gemini");
    const sourceDir = join(roots.geminiDir, "config");
    const targetDir = join(root, "config");
    await ensurePrivateDir(root);
    await ensurePrivateDir(join(root, "antigravity-cli"));
    await ensurePrivateDir(targetDir);
    await linkStaticEntries({ sourceDir, targetDir, entries: ["GEMINI.md", "rules", "skills"] });

    // Only portable MCP definitions cross accounts. Keep OAuth and CLI state private.
    const config = await readJsonRecordIfPresent(join(sourceDir, "mcp_config.json"));
    const safe = sanitizeMcpServersObject(config?.["mcpServers"]) ?? {};
    const mcpServers = Object.fromEntries(
      Object.entries(safe).filter(([, server]) => isRecord(server) && !hasSecretArgument(server)),
    );
    await writeTextAtomicDurable(
      join(targetDir, "mcp_config.json"),
      JSON.stringify({ mcpServers }, null, 2) + "\n",
      0o600,
    );
    return;
  }

  // Gemini CLI: pre-create .gemini and .agents under GEMINI_CLI_HOME.
  const targetGeminiDir = join(isolatedDir, ".gemini");
  const targetAgentsDir = join(isolatedDir, ".agents");
  await ensurePrivateDir(targetGeminiDir);
  await ensurePrivateDir(targetAgentsDir);

  await linkStaticEntries({
    sourceDir: roots.geminiDir,
    targetDir: targetGeminiDir,
    entries: GEMINI_STATIC_ALLOWLIST,
  });
  await linkStaticEntries({
    sourceDir: roots.agentsDir,
    targetDir: targetAgentsDir,
    entries: ["skills"],
  });

  // Copy writable trust-state files once (do not symlink) so isolated accounts cannot mutate host trust.
  for (const filename of GEMINI_COPIED_NON_AUTH_FILES) {
    const dest = join(targetGeminiDir, filename);
    if (await statIfPresent(dest)) continue;
    const srcJson = await readJsonRecordIfPresent(join(roots.geminiDir, filename));
    if (srcJson) {
      await writeTextAtomicDurable(dest, `${JSON.stringify(srcJson, null, 2)}\n`, 0o600);
    }
  }

  const baseSettings = (await readJsonRecordIfPresent(join(roots.geminiDir, "settings.json"))) ?? {};
  const sanitized = sanitizeGeminiSettingsObject(baseSettings);
  await writeTextAtomicDurable(
    join(targetGeminiDir, "settings.json"),
    `${JSON.stringify(sanitized, null, 2)}\n`,
    0o600,
  );
}

// Sign-in command formatter: renders a safe copy-pasteable shell line for isolated sign-in.
const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const PLAIN_POSIX_RE = /^[A-Za-z0-9_./:=@%+-]+$/;
const PLAIN_CMD_RE = /^[A-Za-z0-9_.\\/:=@+-]+$/;
const UNQUOTABLE_CMD_RE = /["%\r\n]/;
const UNQUOTABLE_CHILD_CMD_RE = /["%\r\n&|<>^]/;

function quotePosix(value: string): string {
  return PLAIN_POSIX_RE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function quoteCmd(value: string): string {
  return PLAIN_CMD_RE.test(value) ? value : `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

export function formatSignInCommand(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const env: Array<[string, string]> = [];
  for (const entry of command) {
    const match = ASSIGNMENT_RE.exec(entry);
    if (!match) break;
    env.push([match[1]!, match[2]!]);
  }
  const argv = command.slice(env.length);
  if (argv.length === 0) return undefined;

  if (platform === "win32") {
    const unquotable = env.length > 0 ? UNQUOTABLE_CHILD_CMD_RE : UNQUOTABLE_CMD_RE;
    if ([...env.flat(), ...argv].some((value) => unquotable.test(value))) {
      return undefined;
    }
    const renderedArgv = argv.map(quoteCmd).join(" ");
    if (env.length === 0) return renderedArgv;
    const assignments = env.map(([name, value]) => `set "${name}=${value}" && `).join("");
    return `cmd /s /c "${assignments}${renderedArgv}"`;
  }

  return [
    ...env.map(([name, value]) => `${name}=${quotePosix(value)}`),
    ...argv.map(quotePosix),
  ].join(" ");
}
