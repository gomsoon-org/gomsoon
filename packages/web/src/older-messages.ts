import type { ChatMessage, ChatSessionState, OlderChatMessages } from "@gomsoon/protocol";

/** Where a paired Mac answers with what comes before the messages this device has. */
export function olderMessagesPath(session: ChatSessionState): string {
  const [first] = session.messages;
  const query = new URLSearchParams({ before: first?.id ?? "" });
  if (first?.omitted) {
    query.set("textChars", String(first.omitted.textChars));
    query.set("toolCalls", String(first.omitted.toolCalls));
  }
  return `/api/chat/sessions/${encodeURIComponent(session.sessionId)}/older-messages?${query}`;
}

/** Changes whenever something is put before the messages that are shown. */
export function frontKey(messages: readonly ChatMessage[]): string {
  const [first] = messages;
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
  return {
    ...rest,
    text: head.text.slice(0, chars) + tail.text,
    toolCalls: [
      ...head.toolCalls.map((t) => newer.get(t.id) ?? t),
      ...tail.toolCalls.filter((t) => !known.has(t.id)),
    ],
    ...(head.omitted ? { omitted: head.omitted } : {}),
  };
}

/** False for a page that would leave the chat as it is, so that asking again would never end. */
export function fitsBefore(asked: ChatSessionState, page: OlderChatMessages): boolean {
  const [first] = asked.messages;
  const last = page.messages.at(-1);
  if (!last) return !page.hasOlderMessages;
  return !first || last.id !== first.id || joinMessage(last, first) !== null;
}

/** Puts a page before the messages it was asked for, unless those have changed at the front. */
export function prependOlderMessages<T extends ChatSessionState>(
  chats: Record<string, T>,
  asked: ChatSessionState,
  page: OlderChatMessages,
): Record<string, T> {
  const session = chats[asked.sessionId];
  if (!session || frontKey(session.messages) !== frontKey(asked.messages)) return chats;
  const [first, ...rest] = session.messages;
  let messages = [...page.messages, ...session.messages];
  const last = page.messages.at(-1);
  if (first && last?.id === first.id) {
    const joined = joinMessage(last, first);
    if (!joined) return chats;
    messages = [...page.messages.slice(0, -1), joined, ...rest];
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
