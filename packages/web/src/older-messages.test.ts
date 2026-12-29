import { describe, expect, it } from "vitest";
import { ChatMessageSchema, ChatSessionStateSchema, type ChatMessage, type ChatSessionState } from "@gomsoon/protocol";
import { recoverPrompts, fitsBefore, olderMessagesPath, prependOlderMessages } from "./older-messages";
import { applyChatWsEvent, mergeNewerSessionSnapshot, type ClientChatSessionState } from "./workspace-state";

const NOW = "2026-12-25T01:00:00.000Z";
const message = (id: string, text = id, extra: Partial<ChatMessage> = {}) =>
  ChatMessageSchema.parse({ id, role: "assistant", text, timestamp: NOW, ...extra });
const call = (id: string) => ({ id, name: "Bash", status: "done" as const, summary: "" });

function chat(messages: ChatMessage[], extra: Partial<ChatSessionState> = {}): ClientChatSessionState {
  return ChatSessionStateSchema.parse({
    sessionId: "s1",
    workspaceId: "w1",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    revision: 5,
    messages,
    hasOlderMessages: true,
    transcriptTruncated: true,
    updatedAt: NOW,
    ...extra,
  });
}
const ids = (session?: ChatSessionState) => session?.messages.map((m) => m.id);
const end = { hasOlderMessages: false, transcriptTruncated: false };

describe("older messages", () => {
  it("go before the ones the device has", () => {
    const session = chat([message("c"), message("d")]);
    const map = prependOlderMessages({ s1: session }, session, { messages: [message("a"), message("b")], ...end });
    expect(ids(map["s1"])).toEqual(["a", "b", "c", "d"]);
    expect(map["s1"]).toMatchObject(end);
    expect(map["s1"]!.revision).toBe(5);
  });

  it("complete a message that arrived without its start", () => {
    const cut = message("b", "the end", { omitted: { textChars: 10, toolCalls: 2 }, toolCalls: [call("t3")] });
    const session = chat([cut, message("c")]);
    expect(olderMessagesPath(session)).toBe(
      "/api/chat/sessions/s1/older-messages?before=b&textChars=10&toolCalls=2",
    );
    const middle = message("b", "middle ", { omitted: { textChars: 3, toolCalls: 1 }, toolCalls: [call("t2")] });
    let map = prependOlderMessages({ s1: session }, session, { ...end, messages: [middle], hasOlderMessages: true });
    expect(map["s1"]!.messages[0]).toMatchObject({ text: "middle the end", omitted: middle.omitted });
    const start = message("b", "at ", { toolCalls: [call("t1")] });
    map = prependOlderMessages(map, map["s1"]!, { ...end, messages: [message("a"), start] });
    expect(ids(map["s1"])).toEqual(["a", "b", "c"]);
    expect(map["s1"]!.messages[1]).toMatchObject({ text: "at middle the end" });
    expect(map["s1"]!.messages[1]!.toolCalls.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(map["s1"]!.messages[1]!.omitted).toBeUndefined();
  });

  it("are dropped when the chat changed at the front meanwhile", () => {
    const asked = chat([message("c")]);
    const now = { s1: chat([message("x")]) };
    expect(prependOlderMessages(now, asked, { messages: [message("b")], ...end })).toBe(now);
    expect(prependOlderMessages({}, asked, { messages: [message("b")], ...end })).toEqual({});
  });

  it("bring a tool call only once that was updated before they arrived", () => {
    const cut = message("b", "", { omitted: { textChars: 0, toolCalls: 2 }, toolCalls: [call("t3")] });
    const updated = { ...call("t2"), summary: "finished" };
    const event = { type: "chat_tool_call" as const, sessionId: "s1", turnId: "t", messageId: "b", toolCall: updated, revision: 6 };
    let map = applyChatWsEvent({ s1: chat([cut]) }, event);
    const page = { ...end, messages: [message("b", "", { toolCalls: [call("t1"), call("t2")] })] };
    map = prependOlderMessages(map, map["s1"]!, page);
    expect(map["s1"]!.messages[0]!.toolCalls).toEqual([call("t1"), updated, call("t3")]);
    // Also when the end is sent again first.
    map = applyChatWsEvent({ s1: chat([cut]) }, event);
    const again = message("b", "", { omitted: { textChars: 0, toolCalls: 3 }, toolCalls: [call("t4")] });
    map = mergeNewerSessionSnapshot(map, chat([again], { revision: 7 }));
    map = prependOlderMessages(map, map["s1"]!, page);
    expect(map["s1"]!.messages[0]!.toolCalls.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4"]);
  });

  it("are of no use when nothing comes before the chat because of them", () => {
    const cut = message("c", "end", { omitted: { textChars: 10, toolCalls: 0 } });
    const asked = chat([cut]);
    expect(fitsBefore(asked, { ...end, messages: [message("b")] })).toBe(true);
    expect(fitsBefore(asked, { ...end, messages: [message("c", "too short")] })).toBe(false);
    expect(fitsBefore(asked, { ...end, messages: [], hasOlderMessages: true })).toBe(false);
    // Nothing is left to ask for.
    expect(fitsBefore(chat([message("c")]), { ...end, messages: [] })).toBe(true);
  });

  it("stay when the end of the chat is sent again", () => {
    const held = { s1: chat([message("a"), message("b"), message("c", "half")], end) };
    const next = chat([message("c", "half and the rest"), message("d")], { revision: 6 });
    const map = mergeNewerSessionSnapshot(held, next);
    expect(ids(map["s1"])).toEqual(["a", "b", "c", "d"]);
    expect(map["s1"]!.messages[2]!.text).toBe("half and the rest");
    expect(map["s1"]).toMatchObject({ revision: 6, ...end });
  });

  it("stay when the end of a growing message is sent again without its start", () => {
    const held = { s1: chat([message("a"), message("b", "0123456789", { toolCalls: [call("t1"), call("t2")] })], end) };
    const tail = message("b", "789abc", { omitted: { textChars: 7, toolCalls: 1 }, toolCalls: [call("t2"), call("t3")] });
    const map = mergeNewerSessionSnapshot(held, chat([tail], { revision: 6 }));
    expect(map["s1"]!.messages[1]).toMatchObject({ text: "0123456789abc" });
    expect(map["s1"]!.messages[1]!.omitted).toBeUndefined();
    expect(map["s1"]!.messages[1]!.toolCalls.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("are given up when there is a gap before the end that was sent", () => {
    const held = { s1: chat([message("a"), message("b", "0123")], end) };
    expect(ids(mergeNewerSessionSnapshot(held, chat([message("x")], { revision: 6 }))["s1"])).toEqual(["x"]);
    const beyond = message("b", "tail", { omitted: { textChars: 50, toolCalls: 0 } });
    const map = mergeNewerSessionSnapshot(held, chat([beyond], { revision: 6 }));
    expect(map["s1"]).toMatchObject({ messages: [beyond], hasOlderMessages: true });
  });

  it("stay on screen, and can still be asked for, after a reconnect", () => {
    const held = { s1: chat([message("b"), message("c")]) };
    const summary = chat([], { revision: 7, hasOlderMessages: false, transcriptTruncated: false });
    const map = mergeNewerSessionSnapshot(held, summary, { isSummary: true });
    expect(map["s1"]).toMatchObject({ hasOlderMessages: true, messagesStale: true });
    const later = applyChatWsEvent(map, { type: "chat_session_updated", session: chat([message("c"), message("d")], { revision: 8 }) });
    expect(ids(later["s1"])).toEqual(["b", "c", "d"]);
  });
});

it("keeps only the surviving prefix when a paired Mac rewinds a paged chat", () => {
  const session = chat([message("c"), message("d")]);
  const loaded = prependOlderMessages({ s1: session }, session, { ...end, messages: [message("a"), message("b")] });
  const cut = applyChatWsEvent(loaded, {
    type: "chat_session_updated", session: chat([message("b")], { revision: 6 }),
  });
  expect(ids(cut["s1"])).toEqual(["a", "b"]);
  expect(mergeNewerSessionSnapshot(cut, session)).toBe(cut);
  expect(ids(mergeNewerSessionSnapshot(cut, chat([], { ...end, revision: 7 }))["s1"])).toEqual([]);
});

describe("prompts before a paged reply", () => {
  const prompt = (id: string) => message(id, id, { role: "user" });
  const reply = message("reply", "tail", { streaming: true, omitted: { textChars: 4, toolCalls: 0 } });
  const page = { messages: ["first", "one", "two", "three"].map(prompt), ...end };
  const snapshot = chat([reply], { revision: 6 });

  it("recovers intervening prompts once and preserves live reply updates", () => {
    const held = chat([prompt("first"), message("reply", "head")], end);
    let map = mergeNewerSessionSnapshot({ s1: held }, snapshot);
    const anchor = map["s1"]!.promptAnchor!;
    map = applyChatWsEvent(map, { type: "chat_turn_delta", sessionId: "s1", turnId: "turn",
      messageId: "reply", delta: "!", revision: 7 });
    map = recoverPrompts(map, anchor, page);
    expect(ids(map["s1"])).toEqual(["first", "one", "two", "three", "reply"]);
    expect(map["s1"]!.messages.at(-1)!.text).toBe("headtail!");
    expect(recoverPrompts(map, anchor, page)).toBe(map);
  });

  it("keeps a clipped reply pageable after reopening the chat", () => {
    const map = mergeNewerSessionSnapshot({}, snapshot);
    const shown = recoverPrompts(map, map["s1"]!.promptAnchor!, page)["s1"]!;
    expect(ids(shown)).toEqual(["first", "one", "two", "three", "reply"]);
    expect(shown.hasOlderMessages).toBe(true);
    expect(olderMessagesPath(shown)).toContain("before=reply&textChars=4");
    const loaded = prependOlderMessages({ s1: shown }, shown, {
      ...end, messages: [...page.messages, message("reply", "head")],
    })["s1"]!;
    expect(ids(loaded)).toEqual(["first", "one", "two", "three", "reply"]);
    expect(loaded.messages.at(-1)!.text).toBe("headtail");
    expect(loaded.hasOlderMessages).toBe(false);
  });

  it("ignores a late page after a newer snapshot of the same reply", () => {
    const map = mergeNewerSessionSnapshot({}, snapshot);
    const later = mergeNewerSessionSnapshot(map, { ...snapshot, revision: 7 });
    expect(recoverPrompts(later, map["s1"]!.promptAnchor!, page)).toBe(later);
  });
});

it("keeps history returned with the start of a reply and never moves older prompts after newer ones", () => {
  const first = message("first", "", { role: "user" });
  const last = message("last", "", { role: "user" });
  const reply = message("reply", "tail", { omitted: { textChars: 4, toolCalls: 0 } });
  const snapshot = chat([reply], { revision: 6 });
  const map = mergeNewerSessionSnapshot({ s1: chat([last, reply]) }, snapshot);
  const page = { messages: [message("history"), first, last], ...end };
  const shown = recoverPrompts(map, map["s1"]!.promptAnchor!, page)["s1"]!;
  expect(ids(shown)).toEqual(["first", "last", "reply"]);
  const full = prependOlderMessages({ s1: shown }, shown, {
    ...end, messages: [...page.messages, message("reply", "head")],
  });
  expect(ids(full["s1"])).toEqual(["history", "first", "last", "reply"]);
});

it("does not clip a recovered prompt again while completing the reply", () => {
  const prompt = message("p", "whole", { role: "user" });
  const reply = message("r", "tail", { omitted: { textChars: 4, toolCalls: 0 } });
  const shown = chat([prompt, reply]);
  const page = { ...end, hasOlderMessages: true, messages: [
    message("p", "le", { role: "user", omitted: { textChars: 3, toolCalls: 0 } }),
    message("r", "head"),
  ] };
  expect(prependOlderMessages({ s1: shown }, shown, page)["s1"]!.messages[0]).toEqual(prompt);
});

it("preserves head thoughts and startedAt when joining a clipped message", () => {
  const head = message("r", "head", {
    startedAt: "2026-04-01T10:00:00.000Z",
    thoughts: [{ id: "th-1", text: "Earlier reasoning", done: true }],
  });
  const tail = message("r", "tail", {
    endedAt: "2026-04-01T10:00:30.000Z",
    omitted: { textChars: 4, toolCalls: 0 },
    thoughts: [{ id: "th-2", text: "Later reasoning", done: true }],
  });
  const shown = chat([tail]);
  const joined = prependOlderMessages({ s1: shown }, shown, { ...end, messages: [head] })["s1"]!.messages[0]!;
  expect(joined.startedAt).toBe("2026-04-01T10:00:00.000Z");
  expect(joined.endedAt).toBe("2026-04-01T10:00:30.000Z");
  expect(joined.thoughts?.map((t) => t.id)).toEqual(["th-1", "th-2"]);
});
