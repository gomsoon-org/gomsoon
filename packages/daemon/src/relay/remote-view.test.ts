import {
  MAX_RELAY_WIRE_BYTES as RELAY_FRAME_BYTES,
  type ChatMessage,
  type ChatSessionState,
  type ImportedSessionRecord,
} from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import {
  REMOTE_TRANSCRIPT_CHARS,
  toRemoteChatEvent,
  toRemoteChatSummaries,
  toRemoteImportedSessions,
  toRemoteSession,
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
  it("leaves provider accounts out of sessions and events", () => {
    const full = session([message("m1", "hi")]);
    const view = toRemoteSession(full);
    expect(JSON.stringify(view)).not.toContain("secret");
    expect(view).toMatchObject({ messages: full.messages, transcriptTruncated: false, revision: 3 });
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
