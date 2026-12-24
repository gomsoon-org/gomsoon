import type {
  ChatMessage,
  ChatSessionState,
  ChatToolCall,
  ImportedSessionRecord,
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

function fitMessage(message: ChatMessage, budget: number): ChatMessage {
  const { kept, left } = takeTail<ChatToolCall>(message.toolCalls, Math.floor(budget / 2));
  return {
    ...message,
    text: tailText(message.text, left + Math.floor(budget / 2) - 1_000),
    toolCalls: kept,
  };
}

export function toRemoteSession(session: ChatSessionState): ChatSessionState {
  const {
    activeAccountId: _activeAccountId,
    nativeAccountId: _nativeAccountId,
    accountSwitches: _accountSwitches,
    quotaWait: _quotaWait,
    errorAccountLabel: _errorAccountLabel,
    ...visible
  } = session;
  const { kept } = takeTail(visible.messages, REMOTE_TRANSCRIPT_CHARS);
  // A plugin's notes after a message too big to send whole must not be all that is sent.
  const last = visible.messages.findLastIndex((m) => !m.plugin);
  const newest = visible.messages[last];
  const notes = visible.messages.slice(last + 1);
  let messages = kept;
  if (newest && kept.length <= notes.length) {
    const after = takeTail(notes, REMOTE_TRANSCRIPT_CHARS / 2).kept;
    messages = [fitMessage(newest, REMOTE_TRANSCRIPT_CHARS - jsonLength(after)), ...after];
  }
  const trimmed = messages.length < visible.messages.length || messages !== kept;
  return {
    ...visible,
    messages,
    transcriptTruncated: visible.transcriptTruncated || trimmed,
  };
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

/** `summaries` come newest first. Archived chats are left out, as in the sidebar on the Mac. */
export function toRemoteChatSummaries(
  summaries: readonly ChatSessionState[],
  imported: readonly ImportedSessionRecord[],
): ChatSessionState[] {
  const archived = new Set(imported.filter((s) => s.archivedAt !== null).map((s) => s.id));
  return takeWithinBytes(
    summaries.filter((s) => !archived.has(s.sessionId)).map(toRemoteSession),
    REMOTE_CHAT_SUMMARIES_BYTES,
  );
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
    case "chat_tool_call":
    case "chat_permission_requested":
    case "chat_permission_resolved":
    case "chat_turn_finished":
      return event;
    // Listed one by one so that a new event type fails to compile until someone decides here.
    case "account_switched":
    case "quota_wait_started":
    case "quota_wait_cancelled":
    case "quota_wait_resumed":
      return null;
  }
}
