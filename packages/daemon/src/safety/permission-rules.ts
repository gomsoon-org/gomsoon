/**
 * Declarative host permission rule evaluator.
 *
 * Precedence is fixed and order-independent: deny > ask > allow.
 * Matching is intentionally asymmetric for safety:
 * - deny/ask rules trigger if ANY parsed shell segment (including substitutions, subshells, and
 *   normalized executable basenames) or ANY lexical/symlink-resolved path matches.
 * - allow rules trigger ONLY when the command parses cleanly without unsafe shell constructs
 *   (redirections, substitutions, background `&`, comments, variable expansions, unclosed quotes),
 *   ALL leaf command segments match, and ALL target paths (both lexical and symlink-resolved)
 *   remain within the allowed path scope.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  ChatToolKind,
  HostPermissionRule,
  PermissionRuleEffect,
} from "@gomsoon/protocol";

export interface HostPermissionContext {
  toolName: string;
  category: ChatToolKind;
  command?: string;
  filePath?: string;
  cwd?: string;
  rawInput?: unknown;
}

export interface HostPermissionMatch {
  effect: PermissionRuleEffect;
  ruleId: string;
  ruleName?: string;
}

export interface EvaluateRulesOptions {
  homeDir?: string;
  /** Optional symlink resolver (defaults to realpathSync with nearest-ancestor fallback). */
  resolvePath?: (absPath: string) => string;
}

const EFFECT_RANK: Record<PermissionRuleEffect, number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh"]);
const SUDO_ARG_FLAGS = new Set(["-u", "-g", "-C", "-h", "-p", "-t", "-r", "-D", "-R", "-T", "-U"]);
const XARGS_ARG_FLAGS = new Set(["-n", "-I", "-J", "-L", "-P", "-s", "-d", "-E", "-a", "-R", "-S"]);
const ENV_ARG_FLAGS = new Set(["-u", "-C", "-S"]);

interface ParsedCommandSegment {
  /** Normalized unquoted argv tokens (e.g. ["/bin/rm", "-rf", "foo"]). */
  argv: string[];
  /** Unquoted full command string ("/bin/rm -rf foo"). */
  full: string;
  /** Unquoted command string with executable normalized to basename ("rm -rf foo"). */
  base: string;
}

export interface ParsedShellCommand {
  segments: ParsedCommandSegment[];
  /** True when the command has syntax that allow rules must never auto-approve. */
  unsafeForAllow: boolean;
  /** True when quotes or substitutions could not be parsed cleanly. */
  unparseable: boolean;
  /** True when command arguments contain shell variable expansions ($VAR / ${VAR}) other than literal $HOME. */
  hasUnknownVarExpansion: boolean;
}

/**
 * Linear-time glob matcher supporting `*` and `?` (case-sensitive).
 * Avoids regex backtracking / ReDoS on pathological inputs.
 */
export function matchGlob(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;

  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      starP = p++;
      starT = t;
    } else if (starP !== -1) {
      p = starP + 1;
      t = ++starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Segment-aware path glob matcher supporting `**` (zero or more segments), `*`, and `?`.
 */
export function matchPathGlob(pattern: string, targetPath: string): boolean {
  const normPattern = normalizeSlashes(pattern).replace(/\/+$/, "") || "/";
  const normTarget = normalizeSlashes(targetPath).replace(/\/+$/, "") || "/";

  const pSegs = normPattern.split("/").filter((s) => s.length > 0);
  const tSegs = normTarget.split("/").filter((s) => s.length > 0);

  const memo = new Map<number, boolean>();
  const stride = tSegs.length + 1;

  const dp = (pi: number, ti: number): boolean => {
    const key = pi * stride + ti;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let res = false;
    if (pi === pSegs.length && ti === tSegs.length) {
      res = true;
    } else if (pi < pSegs.length && pSegs[pi] === "**") {
      res = dp(pi + 1, ti) || (ti < tSegs.length && dp(pi, ti + 1));
    } else if (pi < pSegs.length && ti < tSegs.length) {
      res = matchGlob(pSegs[pi]!, tSegs[ti]!) && dp(pi + 1, ti + 1);
    }

    memo.set(key, res);
    return res;
  };

  return dp(0, 0);
}

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

function expandHome(raw: string, homeDir: string): string {
  if (raw === "~" || raw === "$HOME" || raw === "${HOME}") return homeDir;
  if (raw.startsWith("~/")) return join(homeDir, raw.slice(2));
  if (raw.startsWith("$HOME/")) return join(homeDir, raw.slice(6));
  if (raw.startsWith("${HOME}/")) return join(homeDir, raw.slice(8));
  return raw;
}

function defaultResolvePath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    const tail: string[] = [];
    let current = absPath;
    for (let depth = 0; depth < 32; depth++) {
      const parent = dirname(current);
      if (parent === current) break;
      tail.unshift(basename(current));
      current = parent;
      try {
        const realParent = realpathSync(current);
        return join(realParent, ...tail);
      } catch {
        // continue walking up
      }
    }
    return absPath;
  }
}

/**
 * Resolves the static (non-glob) prefix of an absolute path scope through symlinks so e.g.
 * `/tmp/x/**` also matches `/private/tmp/x/a` on macOS.
 */
function resolveScopeVariants(
  rawScope: string,
  cwd: string | undefined,
  homeDir: string,
  resolvePath: (absPath: string) => string,
): string[] {
  const trimmed = normalizeSlashes(rawScope.trim());
  if (!trimmed) return [];
  // Global recursive pattern like `**/.env` or `**/*.key` applies anywhere without cwd anchoring
  if (trimmed.startsWith("**/")) {
    return [trimmed];
  }
  const expanded = expandHome(trimmed, homeDir);
  const lexical = isAbsolute(expanded)
    ? normalizeSlashes(resolve(expanded))
    : cwd
      ? normalizeSlashes(resolve(expandHome(cwd, homeDir), expanded))
      : trimmed;

  const variants = new Set<string>([lexical]);
  if (isAbsolute(lexical)) {
    const segs = lexical.split("/").filter(Boolean);
    const firstGlobIdx = segs.findIndex((s) => s.includes("*") || s.includes("?"));
    const staticSegs = firstGlobIdx === -1 ? segs : segs.slice(0, firstGlobIdx);
    const globSegs = firstGlobIdx === -1 ? [] : segs.slice(firstGlobIdx);
    if (staticSegs.length > 0) {
      const staticPrefix = `/${staticSegs.join("/")}`;
      try {
        const realPrefix = normalizeSlashes(resolve(resolvePath(staticPrefix)));
        const resolvedScope =
          globSegs.length > 0 ? `${realPrefix.replace(/\/+$/, "")}/${globSegs.join("/")}` : realPrefix;
        variants.add(resolvedScope);
      } catch {
        // keep lexical only
      }
    }
  }
  return [...variants];
}

function containsUnexpandedShellVar(token: string): boolean {
  // Remove already-supported leading $HOME / ${HOME}
  const stripped = token.replace(/^\$\{HOME\}(?=\/|$)|^\$HOME(?=\/|$)/, "");
  return /\$[A-Za-z_{}(*]/.test(stripped) || stripped.includes("`");
}

function normalizeCandidatePath(
  rawPath: string,
  cwd: string | undefined,
  homeDir: string,
  resolvePath: (absPath: string) => string,
): { lexical: string; resolved: string; hasUnknownVar: boolean } | null {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || trimmed.includes("\0")) return null;
  const hasUnknownVar = containsUnexpandedShellVar(trimmed);
  const expanded = expandHome(trimmed, homeDir);
  const lexical = isAbsolute(expanded)
    ? resolve(expanded)
    : cwd
      ? resolve(expandHome(cwd, homeDir), expanded)
      : resolve(expanded);
  let resolved = lexical;
  try {
    resolved = resolve(resolvePath(lexical));
  } catch {
    resolved = lexical;
  }
  return { lexical, resolved, hasUnknownVar };
}

interface RawTokenStream {
  commands: string[][];
  substitutions: string[];
  unsafeForAllow: boolean;
  unparseable: boolean;
  hasUnknownVarExpansion: boolean;
}

/**
 * Quote-aware POSIX-like shell lexer/splitter.
 * Correctly handles `'...'`, `"..."` (including apostrophes inside double quotes), `#` comments
 * terminated by newlines, `&&`, `||`, `&`, `;`, `|`, `|&`, `\n`, subshells `(...)`, redirections,
 * `$(...)`, and backtick substitutions.
 */
function lexShellCommand(command: string): RawTokenStream {
  const commands: string[][] = [];
  const substitutions: string[] = [];
  let unsafeForAllow = false;
  let unparseable = false;
  let hasUnknownVarExpansion = false;

  let currentCmd: string[] = [];
  let currentWord = "";
  let hasWord = false;
  let inSingle = false;
  let inDouble = false;

  const finishWord = () => {
    if (hasWord) {
      currentCmd.push(currentWord);
      currentWord = "";
      hasWord = false;
    }
  };
  const finishCmd = () => {
    finishWord();
    if (currentCmd.length > 0) {
      commands.push(currentCmd);
      currentCmd = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentWord += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (next === undefined) {
          unparseable = true;
          unsafeForAllow = true;
        } else if (next === "\n") {
          i++;
        } else if (next === '"' || next === "\\" || next === "$" || next === "`") {
          currentWord += next;
          i++;
        } else {
          currentWord += ch + next;
          i++;
        }
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === "$" && next === "(") {
        unsafeForAllow = true;
        const extracted = readCommandSubstitution(command, i);
        if (!extracted) {
          unparseable = true;
          break;
        }
        if (extracted.inner) substitutions.push(extracted.inner);
        currentWord += command.slice(i, extracted.end + 1);
        i = extracted.end;
        continue;
      }
      if (ch === "`") {
        unsafeForAllow = true;
        const extracted = readBacktickSubstitution(command, i);
        if (!extracted) {
          unparseable = true;
          break;
        }
        if (extracted.inner) substitutions.push(extracted.inner);
        currentWord += command.slice(i, extracted.end + 1);
        i = extracted.end;
        continue;
      }
      if (ch === "$" && next && /[A-Za-z_{?@#*$!]/.test(next)) {
        unsafeForAllow = true;
        const varSlice = command.slice(i);
        if (!/^\$(?:HOME\b|\{HOME\})/.test(varSlice)) {
          hasUnknownVarExpansion = true;
        }
      }
      currentWord += ch;
      continue;
    }

    // Outside quotes
    if (ch === "\\") {
      if (next === undefined) {
        unparseable = true;
        unsafeForAllow = true;
      } else if (next === "\n") {
        i++;
      } else {
        hasWord = true;
        currentWord += next;
        i++;
      }
      continue;
    }

    if (ch === "'") {
      hasWord = true;
      inSingle = true;
      continue;
    }

    if (ch === '"') {
      hasWord = true;
      inDouble = true;
      continue;
    }

    // Comment starts only at the beginning of a word
    if (ch === "#" && !hasWord) {
      unsafeForAllow = true;
      const nl = command.indexOf("\n", i);
      if (nl === -1) break;
      finishCmd();
      i = nl;
      continue;
    }

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      finishWord();
      continue;
    }

    // Command separators
    if (ch === "\n" || ch === ";") {
      finishCmd();
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|") || (ch === "|" && next === "&")) {
      finishCmd();
      i++;
      continue;
    }
    if (ch === "&") {
      // Background operator `&` (or fd redirect like `>&2` handled below)
      unsafeForAllow = true;
      finishCmd();
      continue;
    }
    if (ch === "|") {
      finishCmd();
      continue;
    }

    // Subshell / group delimiters
    if (ch === "(" || ch === ")") {
      unsafeForAllow = true;
      finishCmd();
      continue;
    }
    if ((ch === "{" || ch === "}") && !hasWord && (!next || /[\s;\n]/.test(next))) {
      unsafeForAllow = true;
      finishCmd();
      continue;
    }

    // Redirections and process substitutions
    if (ch === ">" || ch === "<") {
      unsafeForAllow = true;
      if (next === "(") {
        const extracted = readCommandSubstitution(command, i);
        if (!extracted) {
          unparseable = true;
          break;
        }
        if (extracted.inner) substitutions.push(extracted.inner);
        i = extracted.end;
        finishWord();
        continue;
      }
      finishWord();
      if (next === ">" || next === "<" || next === "&") {
        i++;
        if (ch === "<" && next === "<" && command[i + 1] === "<") i++;
      }
      continue;
    }

    // Command substitution $(...)
    if (ch === "$" && next === "(") {
      unsafeForAllow = true;
      hasWord = true;
      const extracted = readCommandSubstitution(command, i);
      if (!extracted) {
        unparseable = true;
        break;
      }
      if (extracted.inner) substitutions.push(extracted.inner);
      currentWord += command.slice(i, extracted.end + 1);
      i = extracted.end;
      continue;
    }

    // Backtick substitution
    if (ch === "`") {
      unsafeForAllow = true;
      hasWord = true;
      const extracted = readBacktickSubstitution(command, i);
      if (!extracted) {
        unparseable = true;
        break;
      }
      if (extracted.inner) substitutions.push(extracted.inner);
      currentWord += command.slice(i, extracted.end + 1);
      i = extracted.end;
      continue;
    }

    // Variable expansion outside quotes
    if (ch === "$" && next && /[A-Za-z_{?@#*$!]/.test(next)) {
      unsafeForAllow = true;
      const varSlice = command.slice(i);
      if (!/^\$(?:HOME\b|\{HOME\})/.test(varSlice)) {
        hasUnknownVarExpansion = true;
      }
    }

    hasWord = true;
    currentWord += ch;
  }

  if (inSingle || inDouble) {
    unparseable = true;
    unsafeForAllow = true;
  }
  finishCmd();

  return { commands, substitutions, unsafeForAllow, unparseable, hasUnknownVarExpansion };
}

function readCommandSubstitution(
  text: string,
  startIdx: number,
): { inner: string; end: number } | null {
  // Starts at `$(` or `<(` or `>(`
  let depth = 1;
  let j = startIdx + 2;
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  while (j < text.length && depth > 0) {
    const c = text[j]!;
    if (esc) {
      esc = false;
    } else if (c === "\\" && !inSingle) {
      esc = true;
    } else if (c === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (c === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (c === "(") depth++;
      else if (c === ")") depth--;
    }
    j++;
  }
  if (depth !== 0) return null;
  return { inner: text.slice(startIdx + 2, j - 1).trim(), end: j - 1 };
}

function readBacktickSubstitution(
  text: string,
  startIdx: number,
): { inner: string; end: number } | null {
  let j = startIdx + 1;
  let esc = false;
  while (j < text.length) {
    const c = text[j]!;
    if (esc) {
      esc = false;
    } else if (c === "\\") {
      esc = true;
    } else if (c === "`") {
      return { inner: text.slice(startIdx + 1, j).trim(), end: j };
    }
    j++;
  }
  return null;
}

/**
 * Strips env assignments, sudo (with flag-argument pairs), env, command, exec, nohup, nice, time,
 * and unwraps xargs target commands.
 */
function stripArgvPrefixes(argv: string[]): string[] {
  let tokens = [...argv];
  for (let pass = 0; pass < 8 && tokens.length > 0; pass++) {
    const head = tokens[0]!;
    // Leading VAR=val assignment
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      tokens = tokens.slice(1);
      continue;
    }
    const exe = basename(head);
    if (exe === "sudo") {
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (SUDO_ARG_FLAGS.has(flag) && i < tokens.length) i++;
      }
      if (i < tokens.length) {
        tokens = tokens.slice(i);
        continue;
      }
      break;
    }
    if (exe === "env") {
      let i = 1;
      while (i < tokens.length) {
        const tok = tokens[i]!;
        if (tok === "--") {
          i++;
          break;
        }
        if (tok.startsWith("-")) {
          i++;
          if (ENV_ARG_FLAGS.has(tok) && i < tokens.length) i++;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          i++;
          continue;
        }
        break;
      }
      if (i < tokens.length) {
        tokens = tokens.slice(i);
        continue;
      }
      break;
    }
    if (exe === "command" || exe === "exec" || exe === "nohup" || exe === "time" || exe === "nice") {
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (exe === "nice" && flag === "-n" && i < tokens.length) i++;
      }
      if (i < tokens.length) {
        tokens = tokens.slice(i);
        continue;
      }
      break;
    }
    if (exe === "xargs") {
      let i = 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "--") break;
        if (XARGS_ARG_FLAGS.has(flag) && i < tokens.length) i++;
      }
      if (i < tokens.length) {
        tokens = tokens.slice(i);
        continue;
      }
      break;
    }
    break;
  }
  return tokens;
}

/**
 * Unwraps shell wrappers like `bash -lc "cmd"`, `bash -l -c "cmd"`, `/bin/zsh -c 'npm test'`.
 * Returns the inner command string if unwrapped, or null otherwise.
 */
function unwrapShellArgv(argv: string[]): string | null {
  if (argv.length < 3) return null;
  const exe = basename(argv[0]!);
  if (!SHELL_WRAPPERS.has(exe)) return null;
  for (let i = 1; i < argv.length - 1; i++) {
    const tok = argv[i]!;
    if (!tok.startsWith("-")) return null;
    if (tok === "--") return null;
    if (tok === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
      return argv[i + 1] ?? null;
    }
  }
  return null;
}

function makeSegment(argv: string[]): ParsedCommandSegment {
  const full = argv.join(" ").replace(/\s+/g, " ").trim();
  const exeBase = basename(argv[0]!);
  const base =
    exeBase !== argv[0] ? [exeBase, ...argv.slice(1)].join(" ").replace(/\s+/g, " ").trim() : full;
  return { argv, full, base };
}

/**
 * Recursively parses a shell command into normalized leaf segments and safety flags.
 * Shell wrappers (`bash -lc '...'`) are replaced by their inner parsed commands so allow rules
 * match wrapped invocations cleanly while deny/ask rules inspect every nested command.
 */
export function parseShellCommand(command: string, depth = 0): ParsedShellCommand {
  const trimmed = command.trim();
  if (!trimmed) {
    return { segments: [], unsafeForAllow: false, unparseable: false, hasUnknownVarExpansion: false };
  }
  if (depth > 4) {
    return {
      segments: [makeSegment([trimmed])],
      unsafeForAllow: true,
      unparseable: true,
      hasUnknownVarExpansion: false,
    };
  }

  const lexed = lexShellCommand(trimmed);
  let unsafeForAllow = lexed.unsafeForAllow;
  let unparseable = lexed.unparseable;
  let hasUnknownVarExpansion = lexed.hasUnknownVarExpansion;
  const segments: ParsedCommandSegment[] = [];

  for (const rawArgv of lexed.commands) {
    const stripped = stripArgvPrefixes(rawArgv);
    if (stripped.length === 0) continue;

    const unwrapped = unwrapShellArgv(stripped);
    if (unwrapped !== null) {
      const inner = parseShellCommand(unwrapped, depth + 1);
      unsafeForAllow ||= inner.unsafeForAllow;
      unparseable ||= inner.unparseable;
      hasUnknownVarExpansion ||= inner.hasUnknownVarExpansion;
      segments.push(...inner.segments);
      continue;
    }

    segments.push(makeSegment(stripped));
  }

  for (const sub of lexed.substitutions) {
    const inner = parseShellCommand(sub, depth + 1);
    unsafeForAllow = true;
    unparseable ||= inner.unparseable;
    hasUnknownVarExpansion ||= inner.hasUnknownVarExpansion;
    segments.push(...inner.segments);
  }

  return { segments, unsafeForAllow, unparseable, hasUnknownVarExpansion };
}

/**
 * Backwards-compatible helper returning unique normalized command strings.
 */
export function extractCommandSegments(command: string): string[] {
  const parsed = parseShellCommand(command);
  const out = new Set<string>();
  for (const seg of parsed.segments) {
    out.add(seg.base);
    if (seg.full !== seg.base) out.add(seg.full);
  }
  return [...out];
}

function extractRawInputPaths(rawInput: unknown): string[] {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return [];
  const obj = rawInput as Record<string, unknown>;
  const found: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === "string" && val.trim()) found.push(val.trim());
  };

  const keys = [
    "filePath",
    "file_path",
    "path",
    "targetPath",
    "target_path",
    "target_file",
    "TargetFile",
    "AbsolutePath",
    "Path",
    "notebook_path",
    "destination",
    "dest",
    "source",
    "src",
    "directory",
    "dir",
    "DirectoryPath",
    "move_path",
    "movePath",
    "newPath",
    "oldPath",
  ];
  for (const key of keys) push(obj[key]);

  if (Array.isArray(obj["paths"])) {
    for (const item of obj["paths"]) push(item);
  }

  // Multi-file edit payloads (e.g. Codex fileChange `changes` array or object map)
  const changes = obj["changes"];
  if (Array.isArray(changes)) {
    for (const entry of changes) {
      if (typeof entry === "string") {
        push(entry);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        push(rec["path"]);
        push(rec["filePath"]);
        push(rec["file_path"]);
        push(rec["newPath"]);
        push(rec["oldPath"]);
        push(rec["movePath"]);
        push(rec["move_path"]);
        push(rec["to"]);
        push(rec["from"]);
      }
    }
  } else if (changes && typeof changes === "object") {
    for (const [key, value] of Object.entries(changes as Record<string, unknown>)) {
      push(key);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>;
        push(rec["path"]);
        push(rec["move_path"]);
        push(rec["movePath"]);
        push(rec["newPath"]);
      }
    }
  }

  return found;
}

function extractCommandPathTokens(parsed: ParsedShellCommand): string[] {
  const tokens: string[] = [];
  for (const seg of parsed.segments) {
    // Inspect argv[1..] so the executable name itself isn't mistaken for a data file,
    // except when the executable is an explicit path like `./script.sh` or `/tmp/evil.sh`.
    const exe = seg.argv[0];
    if (exe && (exe.startsWith("./") || exe.startsWith("../") || exe.startsWith("/") || exe.startsWith("~/"))) {
      tokens.push(exe);
    }
    for (let i = 1; i < seg.argv.length; i++) {
      const raw = seg.argv[i]!;
      if (!raw || raw.includes("://")) continue;
      if (raw.startsWith("-")) {
        const eqIdx = raw.indexOf("=");
        if (eqIdx > 0 && eqIdx < raw.length - 1) {
          const val = raw.slice(eqIdx + 1);
          if (val && !val.includes("://")) tokens.push(val);
        }
        continue;
      }
      // Skip pure numeric arguments (e.g. `head -n 20`, `kill -9 1234`)
      if (/^\d+$/.test(raw)) continue;
      // Treat any explicit path, dotfile (`.env`), or filename with extension/slash as a candidate path
      if (
        raw.startsWith("/") ||
        raw.startsWith("~/") ||
        raw === "~" ||
        raw.startsWith("$HOME") ||
        raw.startsWith("${HOME}") ||
        raw.startsWith("./") ||
        raw.startsWith("../") ||
        raw.startsWith(".") ||
        raw.includes("/") ||
        raw.includes(".") ||
        raw.includes("$")
      ) {
        tokens.push(raw);
      }
    }
  }
  return tokens;
}

interface CandidatePathSet {
  explicitTargets: Array<{ lexical: string; resolved: string; hasUnknownVar: boolean }>;
  allPaths: Array<{ lexical: string; resolved: string; hasUnknownVar: boolean }>;
  hasUnknownVarPath: boolean;
}

function collectCandidatePaths(
  ctx: HostPermissionContext,
  parsedCommand: ParsedShellCommand | null,
  homeDir: string,
  resolvePath: (absPath: string) => string,
): CandidatePathSet {
  const explicitRaw: string[] = [];
  if (ctx.filePath) explicitRaw.push(ctx.filePath);
  explicitRaw.push(...extractRawInputPaths(ctx.rawInput));
  if (parsedCommand) explicitRaw.push(...extractCommandPathTokens(parsedCommand));

  const explicitTargets: Array<{ lexical: string; resolved: string; hasUnknownVar: boolean }> = [];
  let hasUnknownVarPath = false;
  for (const raw of explicitRaw) {
    const norm = normalizeCandidatePath(raw, ctx.cwd, homeDir, resolvePath);
    if (norm) {
      explicitTargets.push(norm);
      if (norm.hasUnknownVar) hasUnknownVarPath = true;
    }
  }

  const allPaths = [...explicitTargets];
  if (ctx.cwd) {
    const cwdNorm = normalizeCandidatePath(ctx.cwd, undefined, homeDir, resolvePath);
    if (cwdNorm) allPaths.push(cwdNorm);
  }

  return { explicitTargets, allPaths, hasUnknownVarPath };
}

function segmentMatchesPattern(seg: ParsedCommandSegment, pattern: string): boolean {
  return matchGlob(pattern, seg.base) || matchGlob(pattern, seg.full);
}

function pathMatchesAnyScope(
  pathPair: { lexical: string; resolved: string },
  scopeVariants: readonly string[],
): boolean {
  return scopeVariants.some(
    (scope) => matchPathGlob(scope, pathPair.lexical) || matchPathGlob(scope, pathPair.resolved),
  );
}

function pathInsideScope(
  pathPair: { lexical: string; resolved: string },
  scopeVariants: readonly string[],
): boolean {
  const lexicalOk = scopeVariants.some((scope) => matchPathGlob(scope, pathPair.lexical));
  const resolvedOk = scopeVariants.some((scope) => matchPathGlob(scope, pathPair.resolved));
  return lexicalOk && resolvedOk;
}

function ruleMatches(
  rule: HostPermissionRule,
  ctx: HostPermissionContext,
  parsedCommand: ParsedShellCommand | null,
  paths: CandidatePathSet,
  homeDir: string,
  resolvePath: (absPath: string) => string,
): boolean {
  if (!rule.enabled) return false;

  // 1. Category check
  if (rule.category !== "any" && rule.category !== ctx.category) {
    return false;
  }

  const commandPattern = rule.commandPattern?.trim();
  const pathScope = rule.pathScope?.trim();

  // Fail closed: an allow rule with category "any" and no commandPattern/pathScope must not wildcard-allow everything accidentally
  if (rule.effect === "allow" && rule.category === "any" && !commandPattern && !pathScope) {
    return false;
  }

  // 2. Command pattern check
  if (commandPattern) {
    if (!parsedCommand || parsedCommand.segments.length === 0) return false;
    if (rule.effect === "allow") {
      // Never auto-allow commands containing unparsed/unsafe shell syntax (redirects, &, substitutions, comments, vars)
      if (parsedCommand.unsafeForAllow || parsedCommand.unparseable) return false;
      if (!parsedCommand.segments.every((seg) => segmentMatchesPattern(seg, commandPattern))) {
        return false;
      }
    } else {
      if (!parsedCommand.segments.some((seg) => segmentMatchesPattern(seg, commandPattern))) {
        return false;
      }
    }
  }

  // 3. Path scope check
  if (pathScope) {
    const scopeVariants = resolveScopeVariants(pathScope, ctx.cwd, homeDir, resolvePath);
    if (scopeVariants.length === 0) return false;

    if (rule.effect === "allow") {
      // Never auto-allow if a command contains dynamic/unknown variable path expansions
      if (paths.hasUnknownVarPath) return false;
      const targets =
        ctx.category === "command"
          ? paths.explicitTargets.length > 0
            ? paths.explicitTargets
            : paths.allPaths
          : paths.explicitTargets;
      if (targets.length === 0) return false;
      const allInside = targets.every((p) => pathInsideScope(p, scopeVariants));
      if (!allInside) return false;
    } else {
      if (paths.allPaths.length === 0) return false;
      const anyHit = paths.allPaths.some((p) => pathMatchesAnyScope(p, scopeVariants));
      if (!anyHit) return false;
    }
  }

  return true;
}

/**
 * Evaluates all enabled host permission rules against a permission request.
 * Returns the highest-precedence match (deny > ask > allow), or null if no rule matched.
 */
export function evaluateHostPermissionRules(
  rules: readonly HostPermissionRule[],
  ctx: HostPermissionContext,
  options: EvaluateRulesOptions = {},
): HostPermissionMatch | null {
  if (rules.length === 0) return null;
  const homeDir = options.homeDir ?? homedir();
  const resolvePath = options.resolvePath ?? defaultResolvePath;

  const parsedCommand = ctx.command ? parseShellCommand(ctx.command) : null;
  const paths = collectCandidatePaths(ctx, parsedCommand, homeDir, resolvePath);

  let best: HostPermissionMatch | null = null;
  for (const rule of rules) {
    if (!ruleMatches(rule, ctx, parsedCommand, paths, homeDir, resolvePath)) continue;
    if (!best || EFFECT_RANK[rule.effect] > EFFECT_RANK[best.effect]) {
      best = {
        effect: rule.effect,
        ruleId: rule.id,
        ...(rule.name ? { ruleName: rule.name } : {}),
      };
      if (best.effect === "deny") {
        return best;
      }
    }
  }

  // Fail closed to "ask" when restrictive rules exist and the command could not be parsed cleanly
  // or contains opaque variable expansions in path arguments that could evade deny/ask rules.
  if (!best || best.effect === "allow") {
    const hasRestrictiveCommandRule = rules.some(
      (r) =>
        r.enabled &&
        (r.effect === "deny" || r.effect === "ask") &&
        (r.category === "any" || r.category === ctx.category) &&
        Boolean(r.commandPattern?.trim()),
    );
    const hasRestrictivePathRule = rules.some(
      (r) =>
        r.enabled &&
        (r.effect === "deny" || r.effect === "ask") &&
        (r.category === "any" || r.category === ctx.category) &&
        Boolean(r.pathScope?.trim()),
    );
    if (parsedCommand?.unparseable && hasRestrictiveCommandRule) {
      return {
        effect: "ask",
        ruleId: "host-unparseable-command",
        ruleName: "Unparseable shell command",
      };
    }
    if ((paths.hasUnknownVarPath || parsedCommand?.hasUnknownVarExpansion) && hasRestrictivePathRule) {
      return {
        effect: "ask",
        ruleId: "host-dynamic-path-expansion",
        ruleName: "Dynamic path expansion",
      };
    }
  }

  return best;
}

/**
 * Returns true if at least one enabled rule can deny or force-ask a permission request.
 * Used to route provider tool approvals through the host callback even in full/auto modes.
 */
export function hasRestrictiveHostRules(rules: readonly HostPermissionRule[]): boolean {
  return rules.some((rule) => rule.enabled && (rule.effect === "deny" || rule.effect === "ask"));
}
