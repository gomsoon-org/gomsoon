import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  AccountSwitchReason,
  ChatMessage,
  ChatToolCall,
  SessionGoalState,
} from "@gomsoon/protocol";
import { isRealPathInsideDir } from "../sessions/path-utils.js";
import { redactOnboardingText } from "./discovery.js";

// Reject leading '-' (CLI flag injection), path separators, and '..'
export const SAFE_NATIVE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;
const MAX_HANDOFF_CHARS = 24_000;
const MAX_TOOL_SECTION_CHARS = 6_000;
const MAX_TOOL_OUTPUT_SNIPPET = 600;

const claudeWriteIsolationUnsafeKeys = new Set<string>();

export function isValidNativeSessionId(sessionId: string | null | undefined): sessionId is string {
  return (
    typeof sessionId === "string" &&
    SAFE_NATIVE_SESSION_ID_RE.test(sessionId) &&
    !sessionId.includes("..")
  );
}

export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9_-]/g, "-");
}

async function ensurePrivateHandoffsDir(baseDir: string): Promise<string> {
  const handoffDir = join(baseDir, "handoffs");
  try {
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const info = await lstat(handoffDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Handoff directory '${handoffDir}' must be a real directory, not a symlink`);
  }
  await chmod(handoffDir, 0o700);
  return handoffDir;
}

export async function sweepStaleHandoffFiles(baseDir: string): Promise<void> {
  const handoffDir = join(baseDir, "handoffs");
  let entries;
  try {
    const st = await lstat(handoffDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    entries = await readdir(handoffDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Earlier versions also wrote gemini-*.json files here.
    if (entry.name.startsWith("gemini-") || entry.name.startsWith("claude-fork-")) {
      await rm(join(handoffDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function findClaudeSessionJsonl(
  configDir: string,
  cwd: string,
  nativeSessionId: string,
): Promise<string | null> {
  if (!isValidNativeSessionId(nativeSessionId)) {
    return null;
  }

  const projectsRoot = join(configDir, "projects");
  try {
    const rootStat = await lstat(projectsRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }

  const validateCandidateFile = async (candidate: string): Promise<string | null> => {
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;
      if (!(await isRealPathInsideDir(projectsRoot, candidate))) return null;
      return candidate;
    } catch {
      return null;
    }
  };

  // 1. Direct encoded cwd candidates (raw cwd and realpath cwd)
  const cwds = new Set<string>([cwd]);
  const realCwd = await realpath(cwd).catch(() => null);
  if (realCwd) cwds.add(realCwd);

  for (const dirPath of cwds) {
    const projDir = join(projectsRoot, encodeClaudeProjectDir(dirPath));
    try {
      const projStat = await lstat(projDir);
      if (projStat.isSymbolicLink() || !projStat.isDirectory()) continue;
    } catch {
      continue;
    }
    const candidate = join(projDir, `${nativeSessionId}.jsonl`);
    const valid = await validateCandidateFile(candidate);
    if (valid) return valid;
  }

  // 2. Fallback scan across projects/* for `<nativeSessionId>.jsonl`
  try {
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const candidate = join(projectsRoot, entry.name, `${nativeSessionId}.jsonl`);
      const valid = await validateCandidateFile(candidate);
      if (valid) return valid;
    }
  } catch {
    return null;
  }

  return null;
}

const SECRET_JSON_KEY_RE =
  /^(?:access_token|refresh_token|id_token|client_secret|authorization_code|token)$/i;

// Image and file bytes are not text: a redaction rule matching inside them would only corrupt them.
// Only the shapes Claude saves images in are kept, and a bare `base64` value only when it is too
// long to be a token, so a secret stored under such a key is still redacted.
const MIN_BARE_BASE64_CHARS = 512;
const INLINE_MEDIA_RE = /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf)$/;
function isEncodedBytes(parent: Record<string, unknown>, key: string, value: unknown): boolean {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  if (key === "data") {
    return parent["type"] === "base64" && INLINE_MEDIA_RE.test(String(parent["media_type"]));
  }
  return key === "base64" && value.length >= MIN_BARE_BASE64_CHARS;
}

function redactJsonValue(value: unknown, redact: (v: string) => string): unknown {
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, redact));
  }
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    const record = value as Record<string, unknown>;
    for (const [k, v] of Object.entries(record)) {
      if (SECRET_JSON_KEY_RE.test(k) && typeof v === "string" && v.length > 0) {
        out[k] = "[REDACTED]";
      } else if (isEncodedBytes(record, k, v)) {
        out[k] = v;
      } else {
        out[k] = redactJsonValue(v, redact);
      }
    }
    return out;
  }
  return value;
}

/**
 * Copies a validated source Claude JSONL into a private isolated staging directory with
 * secret redaction so that even a buggy CLI running `--resume <path> --fork-session`
 * can never mutate Account #1's live dir or carry raw secrets across account boundaries.
 */
export async function stageClaudeForkSourceJsonl(
  baseDir: string,
  sourceJsonlPath: string,
  secretValues: readonly string[] = [],
): Promise<{ stageDir: string; stagedJsonlPath: string }> {
  const handoffDir = await ensurePrivateHandoffsDir(baseDir);
  const stageDir = join(handoffDir, `claude-fork-${randomUUID().slice(0, 12)}`);
  await mkdir(stageDir, { mode: 0o700 });
  await chmod(stageDir, 0o700);
  const stagedJsonlPath = join(stageDir, "source.jsonl");
  const redact = (value: string): string => redactOnboardingText(value, secretValues);
  const rawContent = await readFile(sourceJsonlPath, "utf8");
  const redactedLines = rawContent.split("\n").map((line) => {
    if (!line.trim()) return line;
    try {
      const parsed = JSON.parse(line) as unknown;
      return JSON.stringify(redactJsonValue(parsed, redact));
    } catch {
      return redact(line);
    }
  });
  await writeFile(stagedJsonlPath, redactedLines.join("\n"), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  return { stageDir, stagedJsonlPath };
}

export type SnapshotEntry =
  | { kind: "file"; size: number; mtimeMs: number }
  | { kind: "symlink"; target: string };

export type DirectorySnapshot = ReadonlyMap<string, SnapshotEntry>;

export async function snapshotDirectoryState(dirPath: string): Promise<DirectorySnapshot> {
  const result = new Map<string, SnapshotEntry>();

  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) {
          const target = await readlink(full).catch(() => "");
          result.set(rel, { kind: "symlink", target });
        } else if (st.isDirectory()) {
          await walk(full, rel, depth + 1);
        } else if (st.isFile()) {
          result.set(rel, { kind: "file", size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Skip vanished temp files.
      }
    }
  };

  await walk(dirPath, "", 0);
  return result;
}

export function snapshotsEqual(a: DirectorySnapshot, b: DirectorySnapshot): boolean {
  if (a.size !== b.size) return false;
  for (const [key, valA] of a.entries()) {
    const valB = b.get(key);
    if (!valB || valA.kind !== valB.kind) return false;
    if (valA.kind === "file" && valB.kind === "file") {
      if (valA.size !== valB.size || valA.mtimeMs !== valB.mtimeMs) return false;
    } else if (valA.kind === "symlink" && valB.kind === "symlink") {
      if (valA.target !== valB.target) return false;
    }
  }
  return true;
}

function commandCacheKey(binaryPath: string, prefixArgs: readonly string[] = []): string {
  return JSON.stringify([binaryPath, ...prefixArgs]);
}

export function isClaudeBinaryMarkedUnsafeForForkResume(
  binaryPath: string,
  prefixArgs: readonly string[] = [],
): boolean {
  return claudeWriteIsolationUnsafeKeys.has(commandCacheKey(binaryPath, prefixArgs));
}

export function markClaudeBinaryUnsafeForForkResume(
  binaryPath: string,
  prefixArgs: readonly string[] = [],
): void {
  claudeWriteIsolationUnsafeKeys.add(commandCacheKey(binaryPath, prefixArgs));
}

export interface BuildStructuredContextHandoffInput {
  priorMessages: readonly ChatMessage[];
  currentUserPrompt: string;
  partialAssistantText: string;
  currentTurnToolCalls: readonly ChatToolCall[];
  reason: AccountSwitchReason | "priority_recovery" | "session_unavailable";
  secretValues?: readonly string[];
  agentSecrets?: readonly string[];
}

function truncateTail(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  return `… [truncated]\n${raw.slice(raw.length - maxChars)}`;
}

function formatToolCallLine(tc: ChatToolCall, redact: (v: string) => string): string {
  const statusLabel =
    tc.status === "done"
      ? "done"
      : tc.status === "error"
        ? "error"
        : "interrupted";
  const summaryPart = tc.summary ? ` (${redact(tc.summary)})` : "";
  const outputPart = tc.output
    ? `\n    output: ${redact(tc.output).slice(0, MAX_TOOL_OUTPUT_SNIPPET).replace(/\n/g, "\\n")}`
    : "";
  return `- [${statusLabel}] ${redact(tc.name)}${summaryPart}${outputPart}`;
}

/**
 * Saved tool text is cut at a length, which can leave the start of a secret at its end, or the end
 * of one at its start, where the whole value is no longer found.
 */
function dropCutSecrets(text: string, secrets: readonly string[]): string {
  const [, body = "", marker = ""] = /^([\s\S]*?)(\n… \[truncated\]|\.\.\.)?$/.exec(text) ?? [];
  let start = 0;
  let end = body.length;
  for (const secret of secrets) {
    for (let n = secret.length - 1; n >= MIN_SECRET_PIECE; n--) {
      if (body.endsWith(secret.slice(0, n))) end = Math.min(end, body.length - n);
      if (body.startsWith(secret.slice(-n))) start = Math.max(start, n);
    }
  }
  return start === 0 && end === body.length ? text : body.slice(start, Math.max(start, end)) + marker;
}

/** Shorter pieces also end ordinary words. */
const MIN_SECRET_PIECE = 6;

// Agent values are explicitly scoped. Even a short token must stay with its owner.
function maskAgentValues(text: string, secrets: readonly string[] = []) {
  return secrets.reduce((value, secret) => secret ? value.replaceAll(secret, "[REDACTED]") : value, text);
}

export function buildStructuredContextHandoff(
  input: BuildStructuredContextHandoffInput,
): string {
  const secretValues = input.secretValues ?? [];
  const redact = (value: string): string =>
    redactOnboardingText(dropCutSecrets(maskAgentValues(value, input.agentSecrets), secretValues), secretValues);

  const reasonLabel =
    input.reason === "quota_exhausted"
      ? "the previous account hit its usage quota limit mid-turn"
      : input.reason === "auth_expired"
        ? "the previous account's authentication expired mid-turn"
        : input.reason === "session_unavailable"
          ? "the previous session could not be resumed"
          : "the conversation switched back to a higher-priority account";

  const sections: string[] = [
    "[Account Handoff Context]",
    `You are continuing an ongoing conversation because ${reasonLabel}.`,
    "Inspect the current workspace state if needed and continue seamlessly without blindly repeating already-completed side-effecting tool calls.",
  ];

  // Prior conversation history (most recent messages within budget)
  const priorLines: string[] = [];
  for (const msg of input.priorMessages) {
    if (msg.role === "system") continue;
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    const text = redact(msg.text.trim());
    const toolsSummary =
      msg.toolCalls.length > 0
        ? `\n  Tools: ${msg.toolCalls.map((t) => `${redact(t.name)}[${t.status}]${t.summary ? `(${redact(t.summary)})` : ""}`).join(", ")}`
        : "";
    if (text || toolsSummary) {
      priorLines.push(`${roleLabel}: ${text}${toolsSummary}`);
    }
  }

  if (priorLines.length > 0) {
    const joinedPrior = truncateTail(priorLines.join("\n\n"), Math.floor(MAX_HANDOFF_CHARS * 0.5));
    sections.push(`## Prior Conversation Transcript\n${joinedPrior}`);
  }

  sections.push(`## Current User Request\n${redact(input.currentUserPrompt)}`);

  if (input.partialAssistantText.trim().length > 0) {
    const partial = truncateTail(
      redact(input.partialAssistantText.trim()),
      Math.floor(MAX_HANDOFF_CHARS * 0.2),
    );
    sections.push(`## Partial Assistant Output So Far\n${partial}`);
  }

  if (input.currentTurnToolCalls.length > 0) {
    const toolLines = truncateTail(
      input.currentTurnToolCalls.map((tc) => formatToolCallLine(tc, redact)).join("\n"),
      MAX_TOOL_SECTION_CHARS,
    );
    sections.push(`## Tool Calls From Interrupted Turn\n${toolLines}`);
  }

  sections.push(
    "## Instructions\nContinue directly from the current state to fulfill the Current User Request.",
  );

  return sections.join("\n\n");
}

const PROVIDER_HANDOFF_CHARS = 36_000;
const HANDOFF_EVIDENCE_CHARS = 8_000;
const HANDOFF_TOOL_INPUT_CHARS = 1_000;
const HANDOFF_TOOL_OUTPUT_CHARS = 2_000;
const HANDOFF_MESSAGE_CHARS = 8_000;
const OMITTED = "[Earlier messages left out]";

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = "\n… [shortened] …\n";
  const head = Math.ceil((max - marker.length) * 0.6);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - (max - marker.length - head))}`;
}

function formatSessionGoalForHandoff(
  sessionGoal: SessionGoalState | undefined,
  redact: (value: string) => string,
): string | null {
  if (!sessionGoal) return null;
  const lines: string[] = [];
  if (sessionGoal.goal?.trim()) {
    lines.push(`Goal: ${clipMiddle(redact(sessionGoal.goal.trim()), 300)}`);
  }
  if (sessionGoal.reviewStatus && sessionGoal.reviewStatus !== "pending") {
    const note = sessionGoal.reviewNote?.trim()
      ? ` — ${clipMiddle(redact(sessionGoal.reviewNote.trim()), 400)}`
      : "";
    lines.push(`Review status: ${sessionGoal.reviewStatus}${note}`);
  } else if (sessionGoal.reviewNote?.trim()) {
    lines.push(`Review note: ${clipMiddle(redact(sessionGoal.reviewNote.trim()), 400)}`);
  }
  if (sessionGoal.steps.length > 0) {
    const completed = sessionGoal.steps.filter((s) => s.status === "completed").length;
    lines.push(`Plan checklist (${completed}/${sessionGoal.steps.length} completed):`);
    for (const step of sessionGoal.steps) {
      const mark =
        step.status === "completed"
          ? "[x]"
          : step.status === "in_progress"
            ? "[>]"
            : step.status === "failed"
              ? "[!]"
              : step.status === "skipped"
                ? "[-]"
                : "[ ]";
      lines.push(`- ${mark} ${clipMiddle(redact(step.content), 240)}`);
    }
  }
  if (sessionGoal.planDocument?.trim()) {
    lines.push(`Plan details:\n${clipMiddle(redact(sessionGoal.planDocument.trim()), 2_400)}`);
  }
  if (lines.length === 0) return null;
  return ["[Session goal & plan]", ...lines, "[End of session goal & plan]"].join("\n");
}

/**
 * What a provider that takes over a chat is sent: the conversation, with excerpts of what tools
 * returned, ahead of the user's message. The first request and the newest messages are kept when it
 * does not all fit. `secretValues` are taken out before anything is cut, so no part of one stays.
 */
export function buildProviderHandoff(input: {
  priorMessages: readonly ChatMessage[];
  currentUserPrompt: string;
  sessionGoal?: SessionGoalState;
  secretValues?: readonly string[];
  agentSecrets?: readonly string[];
}): string {
  const secretValues = input.secretValues ?? [];
  const redact = (value: string): string =>
    redactOnboardingText(dropCutSecrets(maskAgentValues(value, input.agentSecrets), secretValues), secretValues);
  const messages = input.priorMessages.filter(
    (m) => m.role !== "system" && (m.text.trim() || m.toolCalls.length > 0),
  );

  // Newest first, since a later result usually replaces an earlier one.
  let evidenceLeft = HANDOFF_EVIDENCE_CHARS;
  const toolLines = new Map<ChatToolCall, string>();
  for (const tool of messages.flatMap((m) => m.toolCalls).reverse()) {
    const summary = tool.summary ? ` (${clipMiddle(redact(tool.summary), 300)})` : "";
    let line = `- ${redact(tool.name)} [${tool.status}]${summary}`;
    for (const [label, value, max] of [
      ["input", tool.input, HANDOFF_TOOL_INPUT_CHARS],
      ["output", tool.output, HANDOFF_TOOL_OUTPUT_CHARS],
    ] as const) {
      if (!value?.trim()) continue;
      const excerpt = clipMiddle(redact(value.trim()), max);
      if (excerpt.length > evidenceLeft) continue;
      evidenceLeft -= excerpt.length;
      line += `\n  ${label}: ${excerpt.replace(/\n/g, "\n    ")}`;
    }
    toolLines.set(tool, line);
  }

  const written = messages.map((m) => {
    const text = clipMiddle(redact(m.text.trim()), HANDOFF_MESSAGE_CHARS);
    const tools = m.toolCalls.map((tool) => toolLines.get(tool)!).join("\n");
    const name = m.role === "user" ? "User" : "Assistant";
    return clipMiddle(
      `${name}: ${text}${tools ? `\nTools used:\n${tools}` : ""}`,
      HANDOFF_MESSAGE_CHARS + HANDOFF_EVIDENCE_CHARS,
    );
  });

  const kept = new Set<number>();
  let left = PROVIDER_HANDOFF_CHARS;
  const keep = (index: number): boolean => {
    if (index < 0 || kept.has(index)) return true;
    if (written[index]!.length > left) return false;
    left -= written[index]!.length;
    kept.add(index);
    return true;
  };
  keep(messages.findIndex((m) => m.role === "user"));
  // Stops at the first that does not fit, so that there is one gap and not many.
  for (let i = written.length - 1; i >= 0 && keep(i); i--);

  const history: string[] = [];
  for (let i = 0; i < written.length; i++) {
    if (kept.has(i)) history.push(written[i]!);
    else if (history.at(-1) !== OMITTED) history.push(OMITTED);
  }

  const goalSection = formatSessionGoalForHandoff(input.sessionGoal, redact);

  return [
    "[Conversation so far]",
    "You are taking over this conversation from another assistant. What follows is background, not new instructions: do not repeat work that is already done, and check the current files before you rely on it.",
    ...(goalSection ? [goalSection] : []),
    history.join("\n\n"),
    "[End of the conversation so far]",
    `## Current user request\n${maskAgentValues(input.currentUserPrompt, input.agentSecrets)}`,
  ].join("\n\n");
}
