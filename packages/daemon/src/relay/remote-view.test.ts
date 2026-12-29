import {
  MAX_RELAY_WIRE_BYTES as RELAY_FRAME_BYTES,
  type ChatMessage,
  type ChatSessionState,
  type ImportedSessionRecord,
} from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import {
  REMOTE_TRANSCRIPT_CHARS,
  changedSessions,
  olderRemoteMessages,
  remoteSessionPage,
  toRemoteChatEvent,
  toRemoteChatSummaries,
  toRemoteImportedSessions,
  toRemoteSession,
  remoteChatText,
  toRemoteText,
} from "./remote-view.js";

const NOW = "2026-12-23T01:00:00.000Z";

function message(id: string, text: string, toolCalls: ChatMessage["toolCalls"] = []): ChatMessage {
  return { id, role: "assistant", text, timestamp: NOW, streaming: false, toolCalls };
}

function session(messages: ChatMessage[]): ChatSessionState {
  return {
    sessionId: "s1",
    workspaceId: "w1",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    mode: "auto",
    status: "waiting_for_quota",
    revision: 3,
    pendingPermissions: [],
    messages,
    transcriptTruncated: false,
    updatedAt: NOW,
    activeAccountId: "secret-active",
    nativeAccountId: "secret-native",
    quotaWait: {
      waitToken: "w",
      turnId: "t",
      provider: "claude",
      targetAccountId: "secret-target",
      targetAccountLabel: "secret@example.com",
      resumeAt: NOW,
      startedAt: NOW,
    },
    accountSwitches: [],
  } as ChatSessionState;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("remote view of a chat", () => {
  it("preserves sidebar outcomes in phone summaries and updates", () => {
    const chat = session([]);
    chat.status = "idle";
    chat.quotaWait = null;
    for (const outcome of ["done", "needs_input", "waiting", "failed", undefined] as const) {
      chat.sidebarOutcome = outcome;
      expect(toRemoteChatSummaries([chat], [])[0]?.sidebarOutcome).toBe(outcome);
      const event = toRemoteChatEvent({ type: "chat_session_updated", session: chat });
      expect(event?.type).toBe("chat_session_updated");
      if (event?.type === "chat_session_updated") expect(event.session.sidebarOutcome).toBe(outcome);
    }
  });

  it("leaves provider accounts out of sessions and events", () => {
    const full = session([message("m1", "hi")]);
    const view = toRemoteSession(full);
    expect(JSON.stringify(view)).not.toContain("secret");
    expect(view).toMatchObject({ messages: full.messages, transcriptTruncated: false, revision: 3 });
    expect(view.quotaWait).toEqual({
      waitToken: "w",
      turnId: "t",
      provider: "claude",
      targetAccountLabel: "An account",
      resumeAt: NOW,
      startedAt: NOW,
    });
    expect(view.hasOlderMessages).toBe(false);
    expect(
      JSON.stringify(toRemoteChatEvent({ type: "chat_session_updated", session: full })),
    ).not.toContain("secret");
    expect(
      toRemoteChatEvent({
        type: "quota_wait_started",
        sessionId: "s1",
        turnId: "t",
        provider: "claude",
        targetAccountId: "secret-target",
        targetAccountLabel: "secret@example.com",
        resumeAt: NOW,
        waitToken: "w",
        revision: 4,
      }),
    ).toBeNull();
  });

  it("keeps a reply too big to send whole when a plugin's note follows it", () => {
    const note = (id: string): ChatMessage => ({
      ...message(id, "Sent"),
      role: "system",
      plugin: { id: "mailer", name: "Mailer" },
    });
    const view = toRemoteSession(session([message("old", "a"), message("reply", "x".repeat(200_000)), note("n1")]));
    expect(view.messages.map((m) => m.id)).toEqual(["reply", "n1"]);
    expect(view.messages[0]!.text.length).toBeGreaterThan(10_000);
    expect(view.transcriptTruncated).toBe(true);
    expect(JSON.stringify(view.messages).length).toBeLessThanOrEqual(REMOTE_TRANSCRIPT_CHARS);
  });

  it("tells a paired device of a plugin's event that is too big to send, without what it carries", () => {
    const event = { type: "plugin_event", pluginId: "a", name: "changed", payload: "x".repeat(100) };
    const small = (text: string) => text.length < 90;
    expect(JSON.parse(toRemoteText(event, small)!)).toEqual({ ...event, payload: null });
    expect(toRemoteText(event, () => true)).toBe(JSON.stringify(event));
    expect(toRemoteText({ type: "plugins_updated", note: "x".repeat(100) }, small)).toBeNull();
  });

  it("fits thousands of sessions into one hello and drops the archived and oldest ones first", () => {
    const imported = Array.from({ length: 4_000 }, (_, i): ImportedSessionRecord => ({
      id: `imported-${i}`,
      workspaceId: "w1",
      provider: "claude",
      nativeId: `native-${i}`,
      cwd: "/repo",
      title: "\uD55C".repeat(60),
      firstPromptPreview: "\uD55C".repeat(160),
      lastPromptPreview: "\uD55C".repeat(160),
      updatedAt: new Date(Date.parse(NOW) + i * 1000).toISOString(),
      importedAt: NOW,
      archivedAt: i % 2 === 0 ? NOW : null,
      messageCount: 1,
      transcriptTruncated: false,
    }));
    const chats = Array.from({ length: 2_000 }, (_, i) => ({
      ...session([]),
      sessionId: `imported-${3_999 - i}`,
      title: "\uD55C".repeat(60),
    }));
    const importedSessions = toRemoteImportedSessions(imported);
    const chatSessions = toRemoteChatSummaries(chats, imported);
    expect(importedSessions[0]?.id).toBe("imported-3999");
    expect(importedSessions.length).toBeGreaterThan(200);
    expect(importedSessions.every((s) => s.archivedAt === null)).toBe(true);
    expect(chatSessions[0]?.sessionId).toBe("imported-3999");
    expect(chatSessions[1]?.sessionId).toBe("imported-3997");
    expect(bytes({ importedSessions, chatSessions })).toBeLessThan(RELAY_FRAME_BYTES * 0.9);
  });

  it("keeps the newest messages within one relay frame", () => {
    // Three bytes per character is the worst case for the character budget.
    const messages = Array.from({ length: 40 }, (_, i) => message(`m${i}`, "\uD55C".repeat(5_000)));
    const view = toRemoteSession(session(messages));
    expect(view.transcriptTruncated).toBe(true);
    expect(view.messages.at(-1)?.id).toBe("m39");
    expect(view.messages.length).toBeGreaterThan(5);
    expect(bytes(view)).toBeLessThan(RELAY_FRAME_BYTES);
  });

  it("shortens a single oversized message from the front, including text that needs escaping", () => {
    const toolCalls = Array.from({ length: 200 }, (_, i) => ({
      id: `tool-${i}`,
      name: "Bash",
      status: "done" as const,
      output: "x".repeat(8_000),
    })) as ChatMessage["toolCalls"];
    for (const text of [`start${"\uD55C".repeat(900_000)}end`, `start${"\x1b".repeat(900_000)}end`]) {
      const view = toRemoteSession(session([message("m1", text, toolCalls)]));
      const [only] = view.messages;
      expect(only?.text.endsWith("end")).toBe(true);
      expect(only?.text.length).toBeGreaterThan(5_000);
      expect(only?.toolCalls.at(-1)?.id).toBe("tool-199");
      expect(view.transcriptTruncated).toBe(true);
      expect(bytes(view)).toBeLessThan(RELAY_FRAME_BYTES);
    }
    for (const char of ["\uD55C", "\x1b"]) {
      const delta = toRemoteChatEvent({
        type: "chat_turn_delta",
        sessionId: "s1",
        turnId: "t",
        messageId: "m1",
        delta: char.repeat(REMOTE_TRANSCRIPT_CHARS * 2),
        revision: 1,
      });
      expect(bytes(delta)).toBeLessThan(RELAY_FRAME_BYTES);
    }
  });
});

describe("loading older messages", () => {
  const tool = (id: string, output: string) =>
    ({ id, name: "Bash", status: "done", summary: "", output }) as ChatMessage["toolCalls"][number];

  /** Pages back to the start the way a paired device does, joining the parts of a cut message. */
  function readAll(full: ChatSessionState) {
    const view = toRemoteSession(full);
    let messages = view.messages;
    let more = view.hasOlderMessages!;
    let pages = 0;
    while (more) {
      const [first] = messages;
      const page = olderRemoteMessages(full, { id: first!.id, ...first!.omitted })!;
      expect(JSON.stringify(page.messages).length).toBeLessThanOrEqual(REMOTE_TRANSCRIPT_CHARS + 1_000);
      const last = page.messages.at(-1)!;
      messages =
        last.id === first!.id
          ? [
              ...page.messages.slice(0, -1),
              {
                ...last,
                text: last.text + first!.text,
                toolCalls: [...last.toolCalls, ...first!.toolCalls],
              },
              ...messages.slice(1),
            ]
          : [...page.messages, ...messages];
      more = page.hasOlderMessages;
      expect((pages += 1)).toBeLessThan(200);
    }
    return { messages: messages.map(({ omitted: _omitted, ...m }) => m), pages };
  }

  it("gives back the whole chat, message by message", () => {
    const full = session(
      Array.from({ length: 100 }, (_, i) => message(`m${i}`, `${i} `.repeat(1_000))),
    );
    const { messages, pages } = readAll(full);
    expect(messages).toEqual(full.messages);
    expect(pages).toBeLessThan(10);
  });

  it("gives back messages too big for one page, with their tool calls", () => {
    const calls = Array.from({ length: 60 }, (_, i) => tool(`t${i}`, `${i}`.repeat(3_000)));
    const full = session([
      message("a", "first"),
      message("b", `start ${"\u{1F600}text ".repeat(40_000)} end`, calls),
      message("c", "last"),
    ]);
    expect(readAll(full).messages).toEqual(full.messages);
  });

  it("sends chat_thought and chat_plan events through to remote clients", () => {
    const thoughtEvent = toRemoteChatEvent({
      type: "chat_thought",
      sessionId: "s1",
      turnId: "t1",
      messageId: "m1",
      thought: { id: "th-1", text: "reasoning text", done: true },
      revision: 2,
    });
    expect(thoughtEvent).toMatchObject({
      type: "chat_thought",
      thought: { id: "th-1", text: "reasoning text", done: true },
    });
    const planEvent = toRemoteChatEvent({
      type: "chat_plan",
      sessionId: "s1",
      turnId: "t1",
      messageId: "m1",
      plan: { entries: [{ content: "Step 1", status: "completed" }] },
      revision: 3,
    });
    expect(planEvent).toMatchObject({
      type: "chat_plan",
      plan: { entries: [{ content: "Step 1", status: "completed" }] },
    });
  });

  it("does not get stuck on a tool call that fits no page", () => {
    const full = session([message("a", "first"), message("b", "", [tool("t", "\x01".repeat(40_000))])]);
    const { messages } = readAll(full);
    expect(messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(messages[1]!.toolCalls[0]!.output!.length).toBeGreaterThan(1_000);
  });

  it("says when the daemon does not have the start either, and when it does not know the message", () => {
    const full = { ...session([message("a", "x"), message("b", "y")]), transcriptTruncated: true };
    expect(olderRemoteMessages(full, { id: "b" })).toEqual({
      messages: [full.messages[0]],
      hasOlderMessages: false,
      transcriptTruncated: true,
    });
    expect(olderRemoteMessages(full, { id: "gone" })).toBeNull();
    // Not a part of the message counted from its end.
    const [, b] = olderRemoteMessages(session([message("a", "x"), message("b", "text")]), { id: "b", textChars: -1 })!
      .messages;
    expect(b?.text ?? "").toBe("");
  });
});

describe("the session list of a paired device", () => {
  const record = (i: number): ImportedSessionRecord => ({
    id: `imported-${i}`,
    workspaceId: "w1",
    provider: "claude",
    nativeId: `native-${i}`,
    cwd: "/Users/dev/projects/shop",
    title: `Session ${i}`,
    firstPromptPreview: "Add a test for the cart total. ".repeat(6),
    lastPromptPreview: null,
    updatedAt: new Date(Date.parse(NOW) - i * 1000).toISOString(),
    importedAt: NOW,
    archivedAt: null,
    messageCount: 4,
    transcriptTruncated: false,
  });
  const imported = Array.from({ length: 1_000 }, (_, i) => record(i));
  const chats = Array.from({ length: 200 }, (_, i) => ({ ...session([]), sessionId: `chat-${i}` }));

  it("comes in pages that are small enough for a slow link and hold everything once", () => {
    const first = remoteSessionPage(chats, imported);
    expect(first.chatSessions[0]!.sessionId).toBe("chat-0");
    expect(first.importedSessions[0]!.id).toBe("imported-0");
    const seen = [first];
    while (seen.at(-1)!.next) seen.push(remoteSessionPage(chats, imported, seen.at(-1)!.next!));
    for (const page of seen) expect(bytes(page)).toBeLessThan(48 * 1024);
    const ids = seen.flatMap((p) => [
      ...p.chatSessions.map((s) => s.sessionId),
      ...p.importedSessions.map((s) => s.id),
    ]);
    const whole = [
      ...toRemoteChatSummaries(chats, imported).map((s) => s.sessionId),
      ...toRemoteImportedSessions(imported).map((s) => s.id),
    ];
    expect([...ids].sort()).toEqual([...whole].sort());
  });

  it("is updated with the sessions that changed only", () => {
    const next = imported.with(3, { ...imported[3]!, archivedAt: NOW });
    expect(changedSessions(imported, [record(-1), ...next])).toEqual([
      record(-1),
      { ...record(3), archivedAt: NOW },
    ]);
    // Too many to send: the device reads the list again.
    expect(changedSessions([], imported)).toBeNull();
  });
});

it("keeps active chats ahead of archived Recents when a paired hello is full", () => {
  const archived = Array.from({ length: 500 }, (_, i) => ({
    ...session([]), sessionId: `old-${i}`, projectId: null, archivedAt: NOW,
  }));
  const all = [...archived, session([])];
  expect(toRemoteChatSummaries(all, [])[0]?.sessionId).toBe("s1");
  expect(remoteSessionPage(all, []).chatSessions[0]?.sessionId).toBe("s1");
});

it("falls back to the safe remote snapshot or identifies the missing chat", () => {
  const frame = { type: "chat_patch", insert: "x".repeat(200) };
  const full = { type: "chat_session_updated", session: { sessionId: "id" } };
  const fits = (text: string) => text.length <= 100;
  const dropped: string[] = [];
  const forget = (id: string) => dropped.push(id);
  expect(JSON.parse(remoteChatText(frame, full, fits, forget)!)).toEqual(full);
  expect(JSON.parse(remoteChatText(frame, { ...full, queue: frame.insert }, fits, forget)!))
    .toEqual({ type: "chat_unreadable", sessionId: "id" });
  expect(dropped).toEqual(["id", "id"]);
});
