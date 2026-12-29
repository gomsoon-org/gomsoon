import type { ClientChatSessionState } from "./workspace-state";
import type { ChatMessage, ChatSessionState, OlderChatMessages } from "@gomsoon/protocol";

type Cursor = Pick<ChatMessage, "id" | "omitted">;

// Prompts recovered ahead of a clipped reply must not hide its missing start.
function cursor<T extends Cursor>(messages: readonly T[]): T | undefined {
  return messages.findLast(m => m.omitted) ?? messages[0];
}

/** Where a paired Mac answers with what comes before the messages this device has. */
export function olderMessagesPath(session: { sessionId: string; messages: readonly Cursor[] }): string {
  const first = cursor(session.messages);
  const query = new URLSearchParams({ before: first?.id ?? "" });
  if (first?.omitted) {
    query.set("textChars", String(first.omitted.textChars));
    query.set("toolCalls", String(first.omitted.toolCalls));
  }
  return `/api/chat/sessions/${encodeURIComponent(session.sessionId)}/older-messages?${query}`;
}

/** Changes whenever something is put before the messages that are shown. */
export function frontKey(messages: readonly ChatMessage[]): string {
  const first = cursor(messages);
  const { textChars = 0, toolCalls = 0 } = first?.omitted ?? {};
  return `${first?.id}/${textChars}/${toolCalls}`;
}

/** `head` is the message up to some point after the start of `tail`, or up to exactly there. */
function joinMessage(head: ChatMessage, tail: ChatMessage): ChatMessage | null {
  const from = head.omitted ?? { textChars: 0, toolCalls: 0 };
  const to = tail.omitted ?? { textChars: 0, toolCalls: 0 };
  const chars = to.textChars - from.textChars;
  const calls = to.toolCalls - from.toolCalls;
  // Something is missing between the two.
  if (chars < 0 || calls < 0 || head.text.length < chars || head.toolCalls.length < calls) return null;
  const { omitted: _omitted, ...rest } = tail;
  // A call that was updated while this device lacked it was put at the end.
  const newer = new Map(tail.toolCalls.map((t) => [t.id, t]));
  const known = new Set(head.toolCalls.map((t) => t.id));
  const headThoughts = head.thoughts ?? [];
  const tailThoughts = tail.thoughts ?? [];
  const newerThoughts = new Map(tailThoughts.map((t) => [t.id, t]));
  const knownThoughts = new Set(headThoughts.map((t) => t.id));
  const mergeThought = (h: NonNullable<ChatMessage["thoughts"]>[number]) => {
    const t = newerThoughts.get(h.id);
    if (!t) return h;
    const keepHeadText = h.text.length > t.text.length && h.text.endsWith(t.text);
    return {
      ...h,
      ...t,
      text: keepHeadText ? h.text : t.text,
      ...(h.done || t.done ? { done: true } : {}),
      ...(h.startedAt ? { startedAt: h.startedAt } : {}),
      ...(t.endedAt ?? h.endedAt ? { endedAt: t.endedAt ?? h.endedAt } : {}),
    };
  };
  const mergedThoughts =
    headThoughts.length || tailThoughts.length
      ? [
          ...headThoughts.map(mergeThought),
          ...tailThoughts.filter((t) => !knownThoughts.has(t.id)),
        ]
      : undefined;
  return {
    ...rest,
    ...(head.startedAt ? { startedAt: head.startedAt } : {}),
    text: head.text.slice(0, chars) + tail.text,
    toolCalls: [
      ...head.toolCalls.map((t) => newer.get(t.id) ?? t),
      ...tail.toolCalls.filter((t) => !known.has(t.id)),
    ],
    ...(mergedThoughts ? { thoughts: mergedThoughts } : {}),
    ...(head.omitted ? { omitted: head.omitted } : {}),
  };
}

/** False for a page that would leave the chat as it is, so that asking again would never end. */
export function fitsBefore(asked: ChatSessionState, page: OlderChatMessages): boolean {
  const first = cursor(asked.messages);
  const last = page.messages.at(-1);
  if (!last) return !page.hasOlderMessages;
  return !first || last.id !== first.id || joinMessage(last, first) !== null;
}

// The two lists end just before the same reply. Keep the longer history
// and any newly inserted prompts, joining the boundary if it was clipped.
function mergePrefix(held: ChatMessage[], page: ChatMessage[]): ChatMessage[] {
  if (!held.length || !page.length) return held.length ? held : page;
  const at = held.findIndex(m => m.id === page[0]!.id);
  if (at < 0) return page;
  const boundary = joinMessage(held[at]!, page[0]!) ?? page[0]!;
  return [...held.slice(0, at), boundary, ...page.slice(1)];
}

/** Puts a page before the messages it was asked for, unless those have changed at the front. */
export function prependOlderMessages<T extends ChatSessionState>(
  chats: Record<string, T>,
  asked: ChatSessionState,
  page: OlderChatMessages,
): Record<string, T> {
  const session = chats[asked.sessionId];
  if (!session || frontKey(session.messages) !== frontKey(asked.messages)) return chats;
  const first = cursor(session.messages);
  const at = first ? session.messages.indexOf(first) : 0;
  let messages = [...page.messages, ...session.messages];
  const last = page.messages.at(-1);
  if (first && last?.id === first.id) {
    const joined = joinMessage(last, first);
    if (!joined) return chats;
    const prefix = mergePrefix(session.messages.slice(0, at), page.messages.slice(0, -1));
    messages = [...prefix, joined, ...session.messages.slice(at + 1)];
  }
  return {
    ...chats,
    [session.sessionId]: {
      ...session,
      messages,
      hasOlderMessages: page.hasOlderMessages,
      transcriptTruncated: page.hasOlderMessages || page.transcriptTruncated,
    },
  };
}

/** Only the consecutive user messages immediately before the reply can be steers. */
export function recoverPrompts(
  chats: Record<string, ClientChatSessionState>,
  anchor: NonNullable<ClientChatSessionState["promptAnchor"]>,
  page: OlderChatMessages,
): Record<string, ClientChatSessionState> {
  const session = chats[anchor.sessionId];
  if (!session || session.promptAnchor !== anchor) return chats;
  const at = session.messages.findIndex(m => m.id === anchor.id);
  if (at < 0) return chats;
  const prompts = page.messages.slice(page.messages.findLastIndex(m => m.role !== "user") + 1);
  const before = mergePrefix(session.messages.slice(0, at), prompts);
  const lostPrefix = at > 0 && before === prompts;
  const messages = [...before, ...session.messages.slice(at)];
  return {
    ...chats,
    [session.sessionId]: {
      ...session,
      promptAnchor: undefined,
      messages,
      hasOlderMessages: messages.some(m => m.omitted) ||
        ((lostPrefix || session.hasOlderMessages) && (page.hasOlderMessages || prompts.length < page.messages.length)),
    },
  };
}

/** A paired Mac sends the end of a chat only. Keeps what was loaded before that end. */
export function keepOlderMessages(
  held: ChatSessionState | undefined,
  incoming: ChatSessionState,
): ChatSessionState {
  const [first, ...rest] = incoming.messages;
  if (!held || !first || !incoming.hasOlderMessages) return incoming;
  const at = held.messages.findIndex((m) => m.id === first.id);
  const joined = at === -1 ? null : joinMessage(held.messages[at]!, first);
  if (!joined) return incoming;
  return {
    ...incoming,
    messages: [...held.messages.slice(0, at), joined, ...rest],
    hasOlderMessages: held.hasOlderMessages,
    transcriptTruncated: held.transcriptTruncated,
  };
}
