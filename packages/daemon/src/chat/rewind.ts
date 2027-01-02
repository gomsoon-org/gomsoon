import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod/v3";
import { ChatMessageSchema, type ChatMessage, type ChatSessionState, type RewindChatRequest } from "@gomsoon/protocol";
import { createTimeoutSignal, NdjsonProcessClient } from "../providers/ndjson-rpc.js";
import { findClaudeSessionJsonl, isValidNativeSessionId } from "../accounts/continuity.js";
import { formatClaudeCommandTag, IGNORED_CLAUDE_USER_PREFIXES } from "../sessions/claude-scanner.js";

const anchorSchema = z.object({
  messageId: z.string(),
  start: z.string().min(1).optional(),
  end: z.string().min(1).optional(),
  mode: z.enum(["both", "conversation"]).optional(),
});
const journalSchema = z.object({
  provider: z.enum(["claude", "codex"]),
  nativeId: z.string().nullable(),
  cwd: z.string(),
  account: z.string().nullable(),
  anchors: z.array(anchorSchema),
  resumeAt: z.string().optional(),
  undo: z.object({
    token: z.string().uuid(),
    messages: z.array(z.custom<ChatMessage>(value => ChatMessageSchema.safeParse(value).success)),
    nativeId: z.string().nullable(),
    resumeAt: z.string().optional(),
    anchors: z.array(anchorSchema),
  }).optional(),
});

type Journal = z.infer<typeof journalSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
type Launch = { binaryPath: string; prefixArgs: string[]; env: Record<string, string> };

function anchorMode(provider: "claude" | "codex", anchor: Anchor): "both" | "conversation" {
  return provider === "claude" && anchor.mode !== "conversation" && Boolean(anchor.start)
    ? "both"
    : "conversation";
}

// Kept on disk beside the transcript, never included in a client snapshot or an agent prompt.
const journals = new WeakMap<ChatSessionState, Journal>();

export function journal(state: ChatSessionState): Journal | undefined {
  const j = journals.get(state);
  if (j && j.provider === state.provider && j.nativeId === state.nativeId &&
      j.cwd === state.cwd && j.account === (state.nativeAccountId ?? null)) return j;
}

export function restoreJournal(state: ChatSessionState, raw: unknown) {
  const parsed = journalSchema.safeParse(raw);
  if (parsed.success) {
    const j = parsed.data;
    // Old Codex boundaries already contain the native id of the target turn.
    if (j.provider === "codex") {
      for (const a of [...j.anchors, ...(j.undo?.anchors ?? [])]) {
        a.messageId = a.messageId.replace(/^boundary:/, "");
      }
    }
    journals.set(state, j);
  }
  refreshControls(state);
}

export function refreshControls(state: ChatSessionState) {
  const j = journal(state);
  const byId = new Map(j?.anchors.map(a => [a.messageId, a]));
  for (const m of state.messages) {
    delete m.rewind;
    const a = byId.get(m.id);
    if (j && a && m.role === "user") {
      m.rewind = anchorMode(j.provider, a);
    }
  }
  if (j?.undo) state.undoRewind = j.undo.token;
  else delete state.undoRewind;
}

function endsAt(anchors: readonly Anchor[], messageId: string): boolean {
  const last = anchors.at(-1)?.messageId;
  return last === messageId || last === "boundary:" + messageId;
}

export function recordAnchor(state: ChatSessionState, anchor: Anchor) {
  if (state.provider !== "codex" && state.provider !== "claude") return;
  if (state.provider === "codex" && !state.nativeId) return;
  const index = state.messages.findIndex(m => m.id === anchor.messageId && m.role === "user");
  if (index < 0) return;
  const prior = journal(state);
  const raw = journals.get(state);
  const sameClaudeScope = !prior && state.provider === "claude" && raw?.provider === "claude" &&
    raw.cwd === state.cwd && raw.account === (state.nativeAccountId ?? null);
  const forkedFromResume = sameClaudeScope && Boolean(raw!.resumeAt);
  const promotedFromNull = sameClaudeScope && raw!.nativeId === null && state.nativeId !== null;
  const anchors = prior
    ? [...prior.anchors]
    : forkedFromResume
      ? raw!.anchors.map(a => ({ ...a, mode: "conversation" as const }))
      : promotedFromNull
        ? [...raw!.anchors]
        : [];
  const previous = state.messages.slice(0, index).findLast(m => m.role === "user");
  // A cut after a gap (provider/account switch or imported transcript)
  // requires a proven boundary, while earlier anchors in the same journal remain valid.
  if (state.provider === "claude" && previous && !endsAt(anchors, previous.id)) {
    // Keep the new end marker for the next prompt, but don't offer this uncertain cut.
    anchors.push({ ...anchor, messageId: "boundary:" + anchor.messageId });
  } else {
    anchors.push(anchor);
  }
  const keepResumeAt = state.provider === "claude" && prior?.resumeAt && anchor.mode === "conversation"
    ? prior.resumeAt
    : undefined;
  journals.set(state, {
    provider: state.provider, nativeId: state.nativeId ?? null, cwd: state.cwd,
    account: state.nativeAccountId ?? null, anchors,
    ...(keepResumeAt ? { resumeAt: keepResumeAt } : {}),
  });
  refreshControls(state);
}

async function withCodex<T>(launch: Launch, session: ChatSessionState,
  work: (client: NdjsonProcessClient, signal: AbortSignal) => Promise<T>): Promise<T> {
  const { prefixArgs, binaryPath, env } = launch;
  if (prefixArgs.includes("exec")) throw new Error("Codex app-server required");
  const client = new NdjsonProcessClient({
    provider: "codex", command: binaryPath, cwd: session.cwd, env,
    args: prefixArgs.includes("app-server") ? prefixArgs : [...prefixArgs, "app-server"],
  });
  const { signal, cleanup } = createTimeoutSignal(30_000);
  try {
    await client.request("initialize", {
      clientInfo: { name: "gomsoon", version: "0.1.0" }, capabilities: { experimentalApi: true },
    }, { signal });
    client.notify("initialized", {});
    return await work(client, signal);
  } finally {
    cleanup();
    await client.close();
  }
}

const turnPage = z.object({
  data: z.array(z.object({
    id: z.string().min(1), status: z.string().optional(),
    startedAt: z.number().nullish(), items: z.array(z.unknown()).optional(),
  })),
  nextCursor: z.string().nullish(),
});

async function* codexTurns(client: NdjsonProcessClient, signal: AbortSignal, threadId: string, itemsView: "summary" | "notLoaded") {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = turnPage.parse(await client.request("thread/turns/list", {
      threadId, cursor, sortDirection: "asc", limit: 100, itemsView,
    }, { signal }));
    yield* page.data;
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Repeated Codex cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

const userItem = z.object({
  type: z.literal("userMessage"), clientId: z.string().nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

// Older app-server histories have no client message ID. Allow for startup time.
const MAX_START_DELAY_MS = 60_000;

function originalPrompt(raw: string) {
  let text = raw.replace(/^Continue fulfilling the previous user request seamlessly[^\n]*\n\nOriginal request:\n/, "");
  if (text.startsWith("[Account Handoff Context]")) {
    text = text.split("## Current User Request\n").at(-1)!.split(/\n\n## (Partial Assistant Output|Tool Calls|Instructions)/)[0]!;
  }
  if (text.startsWith("[Conversation so far]")) text = text.split("## Current user request\n").at(-1)!;
  return text.replace(/(?:^|\n\n)Attached files \(saved on this computer\):(?:\n- [^\n]+)+$/, "");
}

// Only the first input of a turn is a native cut. Later steers share that turn.
export async function recoverCodexAnchors(launch: Launch, state: ChatSessionState, stillCurrent: () => boolean) {
  const threadId = state.nativeId!;
  const revision = state.revision;
  const users = state.messages.filter(m => m.role === "user");
  const known = journal(state);
  const anchors = new Map(known?.anchors.map(a => [a.messageId, a]));
  const byId = new Map(users.map(m => [m.id, m]));
  const byText = new Map<string, ChatMessage[]>();
  for (const m of users) {
    const group = byText.get(m.text) ?? [];
    group.push(m);
    byText.set(m.text, group);
  }
  const recovered = await withCodex(launch, state, async (client, signal) => {
    const directMatches = new Map<string, Anchor>();
    const inferred = new Map<string, Anchor | null>();
    const occurrences = new Map<string, number>();
    const inputs = [];
    for await (const turn of codexTurns(client, signal, threadId, "summary")) {
      const item = turn.items?.find(i => userItem.safeParse(i).success);
      if (!item || turn.status === "inProgress") continue;
      const input = userItem.parse(item);
      const raw = input.content.filter(c => c.type === "text").map(c => c.text).join("");
      const text = byText.has(raw) ? raw : originalPrompt(raw);
      occurrences.set(text, (occurrences.get(text) ?? 0) + 1);
      inputs.push({ id: turn.id, text, clientId: input.clientId, startedAt: turn.startedAt });
    }
    const offsets = new Map<string, number>();
    for (const {id, text, clientId, startedAt} of inputs) {
      const group = byText.get(text);
      const offset = offsets.get(text) ?? 0;
      offsets.set(text, offset + 1);
      const direct = clientId ? byId.get(clientId) : undefined;
      const near = (m: ChatMessage) => startedAt == null ||
        Math.abs(Date.parse(m.timestamp) - startedAt * 1000) <= MAX_START_DELAY_MS;
      const candidates = group && group.length === occurrences.get(text) ? group.slice(offset, offset + 1) : group;
      const matching = group?.length === 1 && occurrences.get(text) === 1 ? group : candidates?.filter(near);
      const message = direct ?? (matching?.length === 1 ? matching[0] : undefined);
      if (!message || anchors.has(message.id)) continue;
      const anchor = { messageId: message.id, start: id, end: id };
      if (direct) {
        // A retried request can span several native turns. Cut before its first attempt.
        if (!directMatches.has(message.id)) directMatches.set(message.id, anchor);
      } else {
        inferred.set(message.id, inferred.has(message.id) ? null : anchor);
      }
    }
    for (const [key, match] of inferred) {
      if (match && !directMatches.has(key)) directMatches.set(key, match);
    }
    return [...directMatches.values()];
  });
  if (!stillCurrent() || !recovered.length || state.revision !== revision || state.nativeId !== threadId || state.activeTurnId) return;
  const used = new Set([...anchors.values()].map(a => a.start));
  for (const a of recovered) {
    if (!used.has(a.start)) anchors.set(a.messageId, a);
  }
  journals.set(state, {
    ...known, provider: "codex", nativeId: threadId, cwd: state.cwd, account: state.nativeAccountId ?? null,
    anchors: users.flatMap(m => anchors.get(m.id) ?? []),
  });
  refreshControls(state);
  return true;
}

function extractClaudePromptText(content: unknown): string | null {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (!trimmed || IGNORED_CLAUDE_USER_PREFIXES.some(p => trimmed.startsWith(p))) return null;
    return content;
  }
  if (Array.isArray(content)) {
    if (content.some(b => b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result")) {
      return null;
    }
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string") {
        const t = (block as { text: string }).text;
        if (!t.trim() || IGNORED_CLAUDE_USER_PREFIXES.some(p => t.trim().startsWith(p))) continue;
        parts.push(t);
      }
    }
    return parts.length > 0 ? parts.join("") : null;
  }
  return null;
}

export async function recoverClaudeAnchors(
  claudeConfigDir: string,
  state: ChatSessionState,
  stillCurrent: () => boolean,
) {
  const nativeId = state.nativeId!;
  const revision = state.revision;
  const jsonlPath = await findClaudeSessionJsonl(claudeConfigDir, state.cwd, nativeId);
  if (!jsonlPath) return false;
  let rawFile: string;
  try {
    rawFile = await readFile(jsonlPath, "utf8");
  } catch {
    return false;
  }
  if (!stillCurrent() || state.revision !== revision || state.nativeId !== nativeId || state.activeTurnId) return false;

  const users = state.messages.filter(m => m.role === "user");
  const known = journal(state);
  const liveAnchors = new Map<string, Anchor>();
  const boundaryAnchors = new Map<string, Anchor>();
  for (const a of known?.anchors ?? []) {
    if (a.messageId.startsWith("boundary:")) {
      boundaryAnchors.set(a.messageId.slice("boundary:".length), a);
    } else {
      liveAnchors.set(a.messageId, a);
    }
  }

  const byText = new Map<string, ChatMessage[]>();
  const addTextKey = (key: string, m: ChatMessage) => {
    const group = byText.get(key) ?? [];
    if (!group.includes(m)) group.push(m);
    byText.set(key, group);
  };
  for (const m of users) {
    addTextKey(m.text, m);
    const trimmed = m.text.trim();
    if (trimmed && trimmed !== m.text) addTextKey(trimmed, m);
  }

  type NativeTurn = { start: string; end?: string; text: string; startedAt: number | null };
  const nativeTurns: NativeTurn[] = [];
  for (const line of rawFile.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry["isSidechain"] === true || entry["isMeta"] === true || entry["isCompactSummary"] === true) continue;
    const type = entry["type"];
    const uuid = typeof entry["uuid"] === "string" && isValidNativeSessionId(entry["uuid"]) ? entry["uuid"] : null;
    if (type === "user" && uuid) {
      const msg = entry["message"] as { content?: unknown } | undefined;
      const raw = extractClaudePromptText(msg?.content);
      if (raw === null) continue;
      const trimmed = raw.trim();
      const cmd = formatClaudeCommandTag(trimmed);
      const text = byText.has(raw) ? raw
        : byText.has(trimmed) ? trimmed
        : cmd && byText.has(cmd) ? cmd
        : originalPrompt(raw);
      const ts = typeof entry["timestamp"] === "string" ? Date.parse(entry["timestamp"]) : Number.NaN;
      nativeTurns.push({ start: uuid, text, startedAt: Number.isFinite(ts) ? ts : null });
    } else if (type === "assistant" && uuid && nativeTurns.length > 0) {
      nativeTurns.at(-1)!.end = uuid;
    }
  }

  const occurrences = new Map<string, number>();
  for (const t of nativeTurns) {
    occurrences.set(t.text, (occurrences.get(t.text) ?? 0) + 1);
  }
  const offsets = new Map<string, number>();
  const inferred = new Map<string, Anchor | null>();
  for (const t of nativeTurns) {
    const group = byText.get(t.text);
    const offset = offsets.get(t.text) ?? 0;
    offsets.set(t.text, offset + 1);
    const near = (m: ChatMessage) => t.startedAt == null ||
      Math.abs(Date.parse(m.timestamp) - t.startedAt) <= MAX_START_DELAY_MS;
    const candidates = group && group.length === occurrences.get(t.text) ? group.slice(offset, offset + 1) : group;
    const matching = group?.length === 1 && occurrences.get(t.text) === 1 ? group : candidates?.filter(near);
    const message = matching?.length === 1 ? matching[0] : undefined;
    if (!message || liveAnchors.has(message.id)) continue;
    const anchor: Anchor = { messageId: message.id, start: t.start, end: t.end, mode: "conversation" };
    inferred.set(message.id, inferred.has(message.id) ? null : anchor);
  }

  const merged = new Map<string, Anchor>(liveAnchors);
  const usedStarts = new Set([...liveAnchors.values()].map(a => a.start).filter(Boolean));
  for (const [id, match] of inferred) {
    if (!match || (match.start && usedStarts.has(match.start))) continue;
    if (!boundaryAnchors.has(id)) {
      merged.set(id, match);
      if (match.start) usedStarts.add(match.start);
    }
  }

  // Promote boundary anchors whose preceding user message is now anchored, and recover
  // trailing or interrupted/failed user messages that never produced a native JSONL turn.
  const isInterruptedOrFailed = (userMsg: ChatMessage) => {
    const idx = state.messages.indexOf(userMsg);
    const next = idx >= 0 ? state.messages[idx + 1] : undefined;
    if (!next || next.role !== "assistant") return false;
    return Boolean(next.interrupted || next.hostError || next.text === "[Turn stopped by user]");
  };

  let lastMatchedIdx = -1;
  for (let i = 0; i < users.length; i++) {
    const u = users[i]!;
    if (merged.has(u.id) || boundaryAnchors.has(u.id)) lastMatchedIdx = i;
  }

  const nextAnchors: Anchor[] = [];
  for (let i = 0; i < users.length; i++) {
    const u = users[i]!;
    const prev = i > 0 ? users[i - 1] : undefined;
    const prevAnchored = !prev || endsAt(nextAnchors, prev.id);
    const live = liveAnchors.get(u.id);
    if (live) {
      nextAnchors.push(live);
      continue;
    }
    const recovered = merged.get(u.id);
    if (recovered) {
      nextAnchors.push(prevAnchored ? recovered : { ...recovered, messageId: "boundary:" + u.id });
      continue;
    }
    const boundary = boundaryAnchors.get(u.id);
    if (boundary) {
      nextAnchors.push(prevAnchored ? { ...boundary, messageId: u.id } : boundary);
      continue;
    }
    const isTrailingAfterMatch = lastMatchedIdx >= 0 && i > lastMatchedIdx;
    if ((isTrailingAfterMatch || isInterruptedOrFailed(u)) && prevAnchored) {
      nextAnchors.push({ messageId: u.id, mode: "conversation" });
    }
  }

  const prevJson = JSON.stringify(known?.anchors ?? []);
  const nextJson = JSON.stringify(nextAnchors);
  if (prevJson === nextJson) return false;

  journals.set(state, {
    ...known, provider: "claude", nativeId, cwd: state.cwd, account: state.nativeAccountId ?? null,
    anchors: nextAnchors,
  });
  refreshControls(state);
  return true;
}

async function forkCodex(launch: Launch, session: ChatSessionState, beforeTurnId: string) {
  const threadId = session.nativeId!;
  return withCodex(launch, session, async (client, signal) => {
    // The previous Gomsoon message may be a steer or may never have reached Codex.
    const prefix: string[] = [];
    let found = false;
    for await (const turn of codexTurns(client, signal, threadId, "notLoaded")) {
      if (turn.status === "inProgress") throw new Error("Codex is busy");
      if (turn.id === beforeTurnId) { found = true; break; }
      prefix.push(turn.id);
    }
    if (!found) throw new Error("Unknown Codex turn");
    if (!prefix.length) return null;
    const result = await client.request("thread/fork", {
      threadId, beforeTurnId, cwd: session.cwd, excludeTurns: true,
      sandbox: "read-only", approvalPolicy: "never", model: session.model,
    }, { signal });
    const id = z.object({ thread: z.object({ id: z.string() }) }).parse(result).thread.id;
    if (!isValidNativeSessionId(id) || id === threadId) throw new Error("Invalid fork");
    // Older servers may silently ignore beforeTurnId.
    let index = 0;
    for await (const turn of codexTurns(client, signal, id, "notLoaded")) {
      if (turn.id !== prefix[index++]) throw new Error("Unexpected Codex fork");
    }
    if (index !== prefix.length) throw new Error("Incomplete Codex fork");
    return id;
  });
}

export async function prepareRewind(
  state: ChatSessionState, request: RewindChatRequest, resolveLaunch: () => Promise<Launch>,
): Promise<{ next: ChatSessionState; history: Journal }> {
  const j = journal(state);
  if (!j) throw new Error("No checkpoint");
  const next = { ...state, updatedAt: new Date().toISOString(), revision: state.revision + 1,
    error: null, status: "idle" as const, sidebarOutcome: undefined };
  const history = { ...j, undo: undefined } as Journal;
  if ("undoToken" in request) {
    if (!j.undo || j.undo.token !== request.undoToken) throw new Error("Expired undo");
    next.messages = [...state.messages, ...j.undo.messages];
    next.nativeId = history.nativeId = j.undo.nativeId;
    if (j.undo.resumeAt) history.resumeAt = j.undo.resumeAt;
    else delete history.resumeAt;
    history.anchors = j.undo.anchors;
  } else {
    const at = state.messages.findIndex(m => m.id === request.messageId && m.role === "user" && m.rewind);
    const index = j.anchors.findIndex(a => a.messageId === request.messageId);
    const point = j.anchors[index];
    if (!point || at < 0) throw new Error("Unknown turn");
    next.messages = state.messages.slice(0, at);
    history.anchors = j.anchors.slice(0, index);
    if (j.provider === "codex") {
      if (!point.start || !isValidNativeSessionId(j.nativeId)) throw new Error("Unknown turn");
      next.nativeId = history.nativeId = await forkCodex(await resolveLaunch(), state, point.start);
      history.undo = { token: randomUUID(), nativeId: j.nativeId, anchors: j.anchors, messages: state.messages.slice(at) };
    } else {
      let previousEnd: string | undefined;
      for (let i = index - 1; i >= 0; i--) {
        const candidate = j.anchors[i]?.end;
        if (candidate && isValidNativeSessionId(candidate)) {
          previousEnd = candidate;
          break;
        }
      }
      if (anchorMode(j.provider, point) === "both") {
        if (!point.start || !isValidNativeSessionId(j.nativeId)) throw new Error("Unknown turn");
        const launch = await resolveLaunch();
        await promisify(execFile)(launch.binaryPath, [...launch.prefixArgs, "--print", "--setting-sources", "user",
          "--resume", j.nativeId, "--rewind-files", z.string().uuid().parse(point.start)], {
          cwd: state.cwd, timeout: 30_000, env: { ...launch.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: "true" },
        });
      } else {
        history.undo = {
          token: randomUUID(),
          nativeId: j.nativeId,
          ...(j.resumeAt ? { resumeAt: j.resumeAt } : {}),
          anchors: j.anchors,
          messages: state.messages.slice(at),
        };
      }
      history.resumeAt = previousEnd;
      if (!previousEnd) next.nativeId = history.nativeId = null;
    }
  }
  journals.set(next, history);
  refreshControls(next);
  return { next, history };
}

export function applyRewind(state: ChatSessionState, prepared: Awaited<ReturnType<typeof prepareRewind>>) {
  Object.assign(state, prepared.next);
  journals.set(state, prepared.history);
  refreshControls(state);
}
