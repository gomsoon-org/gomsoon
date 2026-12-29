import { describe, expect, it } from "vitest";
import { ChatSessionStateSchema } from "@gomsoon/protocol";
import { checkRemoteMessage, readChat, readSessionPage, UnreadableChatError } from "./remote-messages";

const NOW = "2026-12-25T01:00:00.000Z";
const chat = (sessionId: string) => ({
  sessionId,
  workspaceId: "w1",
  provider: "claude",
  title: "Chat",
  cwd: "/repo",
  messages: [{ id: "m1", role: "user", text: "Hi", timestamp: NOW }],
  updatedAt: NOW,
});

describe("messages from a paired Mac", () => {
  it("pass when they are what the app expects", () => {
    const session = ChatSessionStateSchema.parse(chat("s1"));
    expect(checkRemoteMessage({ type: "chat_session_updated", session })).toEqual({
      message: { type: "chat_session_updated", session },
      unreadable: [],
    });
    const delta = { type: "chat_turn_delta", sessionId: "s1", turnId: "t", messageId: "m1", delta: "x", revision: 3 };
    expect(checkRemoteMessage({ ...delta })).toEqual({ message: delta, unreadable: [] });
    const thought = {
      type: "chat_thought",
      sessionId: "s1",
      turnId: "t",
      messageId: "m1",
      thought: { id: "th-1", text: "thinking", done: false },
      revision: 4,
    };
    expect(checkRemoteMessage({ ...thought })).toEqual({ message: thought, unreadable: [] });
    const plan = {
      type: "chat_plan",
      sessionId: "s1",
      turnId: "t",
      messageId: "m1",
      plan: { entries: [{ content: "Step 1", status: "in_progress" }] },
      revision: 5,
    };
    expect(checkRemoteMessage({ ...plan })).toEqual({ message: plan, unreadable: [] });
    const plugin = { type: "plugin_event", pluginId: "p", name: "n", payload: { any: 1 } };
    expect(checkRemoteMessage({ ...plugin })).toEqual({ message: plugin, unreadable: [] });
  });

  it("are dropped when a chat in them is malformed, and name that chat", () => {
    for (const messages of ["no list", [{ id: "m1", role: "user", text: 5, timestamp: NOW }], [null], undefined]) {
      const session = { ...chat("s1"), messages: messages === undefined ? null : messages };
      expect(checkRemoteMessage({ type: "chat_session_updated", session })).toEqual({
        message: null,
        unreadable: ["s1"],
      });
    }
    expect(checkRemoteMessage({ type: "chat_turn_delta", sessionId: "s1", delta: {} })).toEqual({
      message: null,
      unreadable: ["s1"],
    });
    expect(checkRemoteMessage({ type: "chat_session_updated", session: null })).toEqual({
      message: null,
      unreadable: [],
    });
  });

  it("lose only the malformed entries of a list", () => {
    const record = {
      id: "i1",
      workspaceId: "w1",
      provider: "claude",
      nativeId: "n",
      cwd: "/repo",
      title: "T",
      updatedAt: NOW,
      importedAt: NOW,
    };
    const { message, unreadable } = checkRemoteMessage({
      type: "hello",
      daemonBootId: "b",
      workspaces: [{ id: "w1", name: "repo", cwd: "/repo", createdAt: NOW, updatedAt: NOW }, { id: "w2" }],
      importedSessions: [record, { ...record, id: "i2", updatedAt: 7 }, 5],
      chatSessions: [chat("s1"), { ...chat("s2"), status: ["running"] }],
      terminals: "none",
      sidebarState: { projectOrder: "x" },
    });
    expect(message).toMatchObject({
      daemonBootId: "b",
      workspaces: [{ id: "w1" }],
      importedSessions: [{ id: "i1", archivedAt: null }],
      chatSessions: [{ sessionId: "s1" }],
      terminals: [],
    });
    expect(message!["sidebarState"]).toBeUndefined();
    expect(unreadable).toEqual(["s2"]);
  });

  it("may have any type", () => {
    for (const type of ["toString", "constructor", "__proto__", 5, null]) {
      expect(checkRemoteMessage({ type }).message).toEqual({ type });
    }
  });

  it("do not reach a terminal when they are malformed", () => {
    const size = { type: "terminal_size", terminalId: "t", cols: 80, rows: 24, size: "mine" };
    expect(checkRemoteMessage({ ...size }).message).toEqual(size);
    expect(checkRemoteMessage({ ...size, cols: 1e9 }).message).toBeNull();
    expect(checkRemoteMessage({ type: "terminal_output", terminalId: "t", data: 5 }).message).toBeNull();
    const old = { type: "terminal_snapshot", terminalId: "t", data: "", status: "running" };
    expect(checkRemoteMessage({ ...old }).message).toEqual(old);
  });

  it("give a page of the list even when parts of it are malformed", () => {
    expect(readSessionPage({ importedSessions: [{ id: 1 }], next: { chats: 1, imported: 4 } })).toEqual({
      chatSessions: [],
      importedSessions: [],
      next: { chats: 1, imported: 4 },
    });
    expect(readSessionPage({ next: "x" }).next).toBeNull();
  });

  it("make a chat that was asked for fail to load", () => {
    expect(readChat(chat("s1")).messages[0]!.toolCalls).toEqual([]);
    expect(() => readChat({ ...chat("s1"), messages: 1 })).toThrow(UnreadableChatError);
  });
});

it("marks an oversized chat as unreadable until a complete update arrives", () => {
  expect(checkRemoteMessage({ type: "chat_unreadable", sessionId: "one" }))
    .toEqual({ message: null, unreadable: ["one"] });
});
