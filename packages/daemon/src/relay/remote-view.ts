import type {
  ChatMessage,
  ChatSessionState,
  ChatToolCall,
  ImportedSessionRecord,
  OlderChatMessages,
  RemoteSessionCursor,
  RemoteSessionPage,
} from "@gomsoon/protocol";
import type { ChatRuntimeEvent } from "../chat/chat-runtime.js";

/**
 * What a paired device may see of a chat. Provider accounts stay on the Mac. The limits below stay
 * well under the 1 MiB relay frame: a phone receives nothing else while one frame is on its way, so
 * at 16 KB/s even the largest has to arrive before the client gives up on the connection.
 */
export const REMOTE_TRANSCRIPT_CHARS = 64_000;

/** Quotes and backslashes double in JSON, so this leaves room for them and for file entries. */
export const REMOTE_DIFF_PATCH_BYTES = 192 * 1024;

// Session lists share the hello frame with the sidebar state and terminals.
const REMOTE_IMPORTED_SESSIONS_BYTES = 256 * 1024;
const REMOTE_CHAT_SUMMARIES_BYTES = 96 * 1024;

/**
 * One page of the session list. Together with the rest of the hello it has to arrive over 8 KB/s
 * before the client takes the connection for dead, which is 20 seconds without a whole message.
 */
const IMPORTED_PAGE_BYTES = 28 * 1024;
const CHATS_PAGE_BYTES = 16 * 1024;

function jsonLength(value: unknown): number {
  return JSON.stringify(value).length;
}

/** Keeps the end of `text` within `budget` characters of JSON, where escapes take up to six. */
function tailText(text: string, budget: number): string {
  if (jsonLength(text) <= budget) return text;
  let tail = text.slice(-budget);
  while (tail && jsonLength(tail) > budget) {
    tail = tail.slice(Math.ceil(tail.length / 4));
  }
  return tail;
}

function takeTail<T>(items: readonly T[], budget: number): { kept: T[]; left: number } {
  let left = budget;
  let from = items.length;
  while (from > 0) {
    const size = jsonLength(items[from - 1]) + 1;
    if (size > left) break;
    left -= size;
    from -= 1;
  }
  return { kept: items.slice(from), left };
}

/** The end of a message within `budget`, never empty, and what was left out before it. */
function fitMessage(message: ChatMessage, budget: number): ChatMessage {
  const forCalls = message.text ? Math.floor(budget / 2) : budget;
  const { kept, left } = takeTail<ChatToolCall>(message.toolCalls, forCalls);
  const lastCall = message.toolCalls.at(-1);
  if (!message.text && lastCall && kept.length === 0) {
    kept.push({
      ...lastCall,
      summary: tailText(lastCall.summary, Math.floor(budget / 8)),
      input: lastCall.input && tailText(lastCall.input, Math.floor(budget / 4)),
      output: lastCall.output && tailText(lastCall.output, Math.floor(budget / 4)),
    });
  }
  const text = tailText(message.text, left + budget - forCalls - 1_000);
  const thoughts = message.thoughts?.length
    ? takeTail(
        message.thoughts.map((t) => ({ ...t, text: tailText(t.text, Math.max(500, Math.floor(budget / 8))) })),
        Math.max(1_000, Math.floor(budget / 4)),
      ).kept
    : undefined;
  const omitted = {
    textChars: message.text.length - text.length,
    toolCalls: message.toolCalls.length - kept.length,
  };
  return {
    ...message,
    text,
    toolCalls: kept,
    ...(thoughts !== undefined ? { thoughts } : {}),
    ...(omitted.textChars || omitted.toolCalls ? { omitted } : {}),
  };
}

/** The newest messages within one page. If the newest does not fit whole, the end of it. */
function newestMessages(messages: readonly ChatMessage[]): {
  messages: ChatMessage[];
  hasOlderMessages: boolean;
} {
  let { kept } = takeTail(messages, REMOTE_TRANSCRIPT_CHARS);
  // A plugin's notes after a message too big to send whole must not be all that is sent.
  const last = messages.findLastIndex((m) => !m.plugin);
  const newest = messages[last];
  const notes = messages.slice(last + 1);
  let from = messages.length - kept.length;
  if (newest && kept.length <= notes.length) {
    const after = takeTail(notes, REMOTE_TRANSCRIPT_CHARS / 2).kept;
    kept = [fitMessage(newest, REMOTE_TRANSCRIPT_CHARS - jsonLength(after)), ...after];
    from = last;
  }
  return { messages: kept, hasOlderMessages: from > 0 || kept[0]?.omitted !== undefined };
}

export function toRemoteSession(session: ChatSessionState): ChatSessionState {
  const {
    providerSources: _providerSources,
    activeAccountId: _activeAccountId,
    nativeAccountId: _nativeAccountId,
    accountSwitches: _accountSwitches,
    quotaWait,
    errorAccountLabel: _errorAccountLabel,
    ...visible
  } = session;
  const { messages, hasOlderMessages } = newestMessages(visible.messages);
  return {
    ...visible,
    ...(quotaWait
      ? {
          quotaWait: {
            ...quotaWait,
            targetAccountId: undefined,
            // Clients from before this wait was sent put a name into their text.
            targetAccountLabel: "An account",
          },
        }
      : {}),
    messages,
    hasOlderMessages,
    transcriptTruncated: visible.transcriptTruncated || hasOlderMessages,
  };
}

/**
 * The messages right before the ones a paired device has. `before` is the first message it has,
 * with what it lacks of that message's start. Null when the chat has no such message.
 */
export function olderRemoteMessages(
  session: ChatSessionState,
  before: { id: string; textChars?: number; toolCalls?: number },
): OlderChatMessages | null {
  const at = session.messages.findIndex((m) => m.id === before.id);
  if (at === -1) return null;
  const older = session.messages.slice(0, at);
  if (before.textChars || before.toolCalls) {
    const message = session.messages[at]!;
    older.push({
      ...message,
      text: message.text.slice(0, Math.max(0, before.textChars ?? 0)),
      toolCalls: message.toolCalls.slice(0, Math.max(0, before.toolCalls ?? 0)),
    });
  }
  return { ...newestMessages(older), transcriptTruncated: session.transcriptTruncated };
}

function takeWithinBytes<T>(items: readonly T[], budget: number): T[] {
  let left = budget;
  const kept: T[] = [];
  for (const item of items) {
    left -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (left < 0) break;
    kept.push(item);
  }
  return kept;
}

/** Drops the last prompt preview, which no client shows, and the oldest sessions if they do not fit. */
export function toRemoteImportedSessions(
  sessions: readonly ImportedSessionRecord[],
): ImportedSessionRecord[] {
  const newestFirst = sessions
    .map((s) => ({ ...s, lastPromptPreview: null }))
    .sort(
      (a, b) =>
        Number(a.archivedAt !== null) - Number(b.archivedAt !== null) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
  return takeWithinBytes(newestFirst, REMOTE_IMPORTED_SESSIONS_BYTES);
}

/** Preserve newest-first ordering within each group. Active chats get the frame budget first. */
export function toRemoteChatSummaries(
  summaries: readonly ChatSessionState[],
  imported: readonly ImportedSessionRecord[],
): ChatSessionState[] {
  const archived = new Set(imported.filter((s) => s.archivedAt !== null).map((s) => s.id));
  return takeWithinBytes(
    summaries
      .filter((s) => !archived.has(s.sessionId))
      .sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)))
      .map(toRemoteSession),
    REMOTE_CHAT_SUMMARIES_BYTES,
  );
}

/** One page of the session list, newest first, for devices that ask for it page by page. */
export function remoteSessionPage(
  summaries: readonly ChatSessionState[],
  imported: readonly ImportedSessionRecord[],
  from: RemoteSessionCursor = { chats: 0, imported: 0 },
): RemoteSessionPage {
  const chats = toRemoteChatSummaries(summaries, imported).slice(from.chats);
  const records = toRemoteImportedSessions(imported).slice(from.imported);
  const chatSessions = takePage(chats, CHATS_PAGE_BYTES);
  const importedSessions = takePage(records, IMPORTED_PAGE_BYTES);
  const more = chatSessions.length < chats.length || importedSessions.length < records.length;
  return {
    chatSessions,
    importedSessions,
    next: more
      ? {
          chats: from.chats + chatSessions.length,
          imported: from.imported + importedSessions.length,
        }
      : null,
  };
}

/** Never empty while there are items, so that paging always ends. */
function takePage<T>(items: readonly T[], budget: number): T[] {
  const page = takeWithinBytes(items, budget);
  return page.length > 0 ? page : items.slice(0, 1);
}

/** The imported sessions that are new or different. Records are never removed, only changed. */
export function changedRecords(
  before: readonly ImportedSessionRecord[],
  after: readonly ImportedSessionRecord[],
): ImportedSessionRecord[] {
  const known = new Map(before.map((s) => [s.id, JSON.stringify(s)]));
  return after.filter((s) => known.get(s.id) !== JSON.stringify(s));
}

/** The same for a paired device, or null when they are too many for one message. */
export function changedSessions(
  before: readonly ImportedSessionRecord[],
  after: readonly ImportedSessionRecord[],
): ImportedSessionRecord[] | null {
  const changed = toRemoteImportedSessions(changedRecords(before, after));
  return Buffer.byteLength(JSON.stringify(changed)) <= IMPORTED_PAGE_BYTES ? changed : null;
}

/**
 * What a paired device is sent of a message to all apps, or null when it cannot be sent. A plugin's
 * event that is too big still arrives, without what it carries, so that its screens ask again.
 */
export function toRemoteText(message: object, fits: (text: string) => boolean): string | null {
  const text = JSON.stringify(message);
  if (fits(text)) return text;
  if ((message as { type?: unknown }).type !== "plugin_event") return null;
  const bare = JSON.stringify({ ...message, payload: null });
  return fits(bare) ? bare : null;
}

/** Returns null for events that describe provider accounts. */
export function toRemoteChatEvent(event: ChatRuntimeEvent): ChatRuntimeEvent | null {
  switch (event.type) {
    case "chat_session_updated":
      return { ...event, session: toRemoteSession(event.session) };
    case "chat_turn_delta":
      return { ...event, delta: tailText(event.delta, REMOTE_TRANSCRIPT_CHARS) };
    case "chat_context_updated":
    case "chat_tool_call":
    case "chat_plan":
    case "chat_permission_requested":
    case "chat_permission_resolved":
    case "chat_loop_paused":
    case "chat_loop_resolved":
    case "chat_turn_finished":
      return event;
    case "chat_thought":
      return {
        ...event,
        thought: {
          ...event.thought,
          text: tailText(event.thought.text, REMOTE_TRANSCRIPT_CHARS),
        },
      };
    // Listed one by one so that a new event type fails to compile until someone decides here.
    case "account_switched":
    case "quota_wait_started":
    case "quota_wait_cancelled":
    case "quota_wait_resumed":
      return null;
  }
}

/** If neither representation fits, make the missing chat visible to the reader. */
export function remoteChatText(
  frame: object, original: object, fits: (text: string) => boolean, forget: (id: string) => void,
): string | null {
  const text = toRemoteText(frame, fits);
  if (text !== null || frame === original) return text;
  const { session } = original as { session: ChatSessionState };
  forget(session.sessionId);
  return toRemoteText(original, fits) ?? toRemoteText({ type: "chat_unreadable", sessionId: session.sessionId }, fits);
}
