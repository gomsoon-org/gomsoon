import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod/v3";
import { ChatMessageSchema, type ChatMessage, type ChatSessionState, type RewindChatRequest } from "@gomsoon/protocol";
import { createTimeoutSignal, NdjsonProcessClient } from "../providers/ndjson-rpc.js";
import { isValidNativeSessionId } from "../accounts/continuity.js";

const anchorSchema = z.object({
  messageId: z.string(),
  start: z.string().min(1),
  end: z.string().min(1),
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
    nativeId: z.string(),
    anchors: z.array(anchorSchema),
  }).optional(),
});

type Journal = z.infer<typeof journalSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
type Launch = { binaryPath: string; prefixArgs: string[]; env: Record<string, string> };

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
  const ids = new Set(j?.anchors.map(a => a.messageId));
  for (const m of state.messages) {
    delete m.rewind;
    if (j && ids.has(m.id) && m.role === "user") {
      m.rewind = j.provider === "claude" ? "both" : "conversation";
    }
  }
  if (j?.undo) state.undoRewind = j.undo.token;
  else delete state.undoRewind;
}

export function recordAnchor(state: ChatSessionState, anchor: Anchor) {
  if (!state.nativeId || (state.provider !== "codex" && state.provider !== "claude")) return;
  const prior = journal(state);
  const anchors = prior ? [...prior.anchors] : [];
  const index = state.messages.findIndex(m => m.id === anchor.messageId);
  const previous = state.messages.slice(0, index).findLast(m => m.role === "user");
  // A cut after a gap (interrupted turn, provider/account switch, or imported transcript)
  // requires a proven boundary, while earlier anchors in the same journal remain valid.
  if (state.provider === "claude" && previous && anchors.at(-1)?.messageId !== previous.id && anchors.at(-1)?.messageId !== "boundary:" + previous.id) {
    // Keep the new end marker for the next prompt, but don't offer this uncertain cut.
    anchors.push({ ...anchor, messageId: "boundary:" + anchor.messageId });
  } else {
    anchors.push(anchor);
  }
  journals.set(state, {
    provider: state.provider, nativeId: state.nativeId, cwd: state.cwd,
    account: state.nativeAccountId ?? null, anchors,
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
    history.anchors = j.undo.anchors;
  } else {
    const at = state.messages.findIndex(m => m.id === request.messageId && m.role === "user" && m.rewind);
    const index = j.anchors.findIndex(a => a.messageId === request.messageId);
    const point = j.anchors[index];
    if (!point || at < 0 || !isValidNativeSessionId(j.nativeId)) throw new Error("Unknown turn");
    const previous = j.anchors[index - 1];
    next.messages = state.messages.slice(0, at);
    history.anchors = j.anchors.slice(0, index);
    if (j.provider === "codex") {
      next.nativeId = history.nativeId = await forkCodex(await resolveLaunch(), state, point.start);
      history.undo = { token: randomUUID(), nativeId: j.nativeId, anchors: j.anchors, messages: state.messages.slice(at) };
    } else {
      const launch = await resolveLaunch();
      await promisify(execFile)(launch.binaryPath, [...launch.prefixArgs, "--print", "--setting-sources", "user",
        "--resume", j.nativeId, "--rewind-files", z.string().uuid().parse(point.start)], {
        cwd: state.cwd, timeout: 30_000, env: { ...launch.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: "true" },
      });
      history.resumeAt = previous?.end;
      if (!previous) next.nativeId = history.nativeId = null;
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
