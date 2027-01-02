import { describe, expect, it } from "vitest";
import type { ChatSessionState } from "@gomsoon/protocol";
import {
  applyChatWsEvent,
  listedChats,
  mergeNewerSessionSnapshot,
  mergeSidebarSessions,
  sidebarStatus,
  replaceSessionsForBootChange,
} from "./workspace-state";

function makeSession(overrides: Partial<ChatSessionState> = {}): ChatSessionState {
  return {
    sessionId: "chat-1",
    workspaceId: "ws-1",
    provider: "claude",
    nativeId: null,
    title: "Live chat",
    cwd: "/repo",
    mode: "auto",
    status: "running",
    revision: 5,
    activeTurnId: "turn-1",
    pendingPermissions: [],
    transcriptTruncated: false,
    messages: [
      {
        id: "m1",
        role: "user",
        text: "Hi",
        timestamp: "2026-12-22T11:00:00.000Z",
        streaming: false,
        toolCalls: [],
      },
      {
        id: "m2",
        role: "assistant",
        text: "Hel",
        timestamp: "2026-12-22T11:00:01.000Z",
        streaming: true,
        toolCalls: [],
      },
    ],
    error: null,
    updatedAt: "2026-12-22T11:00:01.000Z",
    ...overrides,
  };
}

describe("workspace-state", () => {
  it("leaves out an imported chat whose record says it is archived or was not sent", () => {
    const imported = makeSession({ sessionId: "old", importedAt: "2026-12-20T00:00:00.000Z" });
    const ids = (openKnown: boolean) =>
      mergeSidebarSessions([], [makeSession(), imported], openKnown).map((s) => s.id).sort();
    expect(ids(true)).toEqual(["chat-1"]);
    // The list of a paired Mac can still be on its way.
    expect(ids(false)).toEqual(["chat-1", "old"]);
  });

  describe("what the lists show", () => {
    const chats = { "chat-1": makeSession(), "chat-2": makeSession({ sessionId: "chat-2" }) };
    const known = listedChats({}, chats);

    it("stays the same while a reply streams", () => {
      const next = applyChatWsEvent(chats, {
        type: "chat_turn_delta", sessionId: "chat-1", turnId: "turn-1", messageId: "m2", delta: "lo", revision: 6,
      });
      expect(next["chat-1"]!.messages[1]!.text).toBe("Hello");
      expect(listedChats(known, next)).toBe(known);
    });

    it.each<[string, Partial<ChatSessionState>]>([
      ["title", { title: "Renamed" }],
      ["status", { status: "idle" }],
      ["project", { projectId: "p2" }],
      ["parent", { parentSessionId: "chat-2" }],
      ["time", { updatedAt: "2026-12-22T12:00:00.000Z" }],
      ["archived mark", { archivedAt: "2026-12-22T12:00:00.000Z" }],
      ["open permissions", { pendingPermissions: [] }],
    ])("changes with a new %s", (_, change) => {
      const next = { ...chats, "chat-1": { ...chats["chat-1"], ...change } };
      expect(listedChats(known, next)).toBe(next);
    });

    it("changes when a chat is added, removed or replaced by another", () => {
      const { "chat-1": first, "chat-2": second } = chats;
      const others: Record<string, ChatSessionState>[] = [
        { ...chats, "chat-3": second }, { "chat-1": first }, { "chat-1": first, "chat-3": second },
      ];
      for (const next of others) {
        expect(listedChats(known, next)).toBe(next);
      }
    });
  });

  it("updates only the current turn's context without replacing messages", () => {
    const live = makeSession();
    const input = { "chat-1": live };
    const usage = { id: "a", used: 12, window: 400000, choices: [], compact: false };
    const event = { type: "chat_context_updated" as const, sessionId: "chat-1", turnId: "turn-1", revision: 6, usage };
    const updated = applyChatWsEvent(input, event);
    expect(updated["chat-1"]?.contextUsage).toEqual(usage);
    expect(updated["chat-1"]?.messages).toBe(live.messages);
    expect(applyChatWsEvent(updated, { ...event, revision: 4, usage: null })).toBe(updated);
    expect(applyChatWsEvent(updated, { ...event, turnId: "old", usage: null })).toBe(updated);
    expect(applyChatWsEvent(updated, { ...event, revision: 7, usage: null })["chat-1"]?.contextUsage).toBeUndefined();
  });
  it("applies streaming delta, tool call, permission, and finish WS events cleanly", () => {
    let state: Record<string, ChatSessionState> = { "chat-1": makeSession() };

    state = applyChatWsEvent(state, {
      type: "chat_turn_delta",
      sessionId: "chat-1",
      turnId: "turn-1",
      messageId: "m2",
      delta: "lo world",
    });
    expect(state["chat-1"]?.messages[1]?.text).toBe("Hello world");

    state = applyChatWsEvent(state, {
      type: "chat_tool_call",
      sessionId: "chat-1",
      turnId: "turn-1",
      messageId: "m2",
      toolCall: { id: "tc-1", name: "Bash", status: "running", summary: "pnpm test" },
    });
    expect(state["chat-1"]?.messages[1]?.toolCalls).toHaveLength(1);

    state = applyChatWsEvent(state, {
      type: "chat_permission_requested",
      permission: {
        id: "perm-1",
        sessionId: "chat-1",
        turnId: "turn-1",
        toolName: "Bash",
        summary: "Run pnpm test",
        command: "pnpm test",
        createdAt: "2026-12-22T11:00:02.000Z",
        status: "pending",
      },
    });
    expect(state["chat-1"]?.status).toBe("waiting_permission");
    expect(state["chat-1"]?.pendingPermissions).toHaveLength(1);

    state = applyChatWsEvent(state, {
      type: "chat_permission_resolved",
      sessionId: "chat-1",
      permissionId: "perm-1",
      decision: "allow_once",
    });
    expect(state["chat-1"]?.pendingPermissions).toHaveLength(0);
    expect(state["chat-1"]?.status).toBe("running");

    state = applyChatWsEvent(state, {
      type: "chat_turn_finished",
      sessionId: "chat-1",
      turnId: "turn-1",
      status: "completed",
    });
    expect(state["chat-1"]?.status).toBe("idle");
    expect(state["chat-1"]?.messages[1]?.streaming).toBe(false);
  });

  it("merges imported sessions and newly created live chat sessions per workspace without duplicates", () => {
    const merged = mergeSidebarSessions(
      [
        {
          id: "sess-1",
          workspaceId: "ws-1",
          provider: "claude",
          nativeId: "nat-1",
          cwd: "/repo",
          title: "Imported one",
          firstPromptPreview: null,
          lastPromptPreview: null,
          updatedAt: "2026-12-22T10:00:00.000Z",
          importedAt: "2026-12-22T10:05:00.000Z",
          archivedAt: null,
          messageCount: 2,
          transcriptTruncated: false,
        },
      ],
      [
        makeSession({ sessionId: "sess-1", title: "Imported one (live)", updatedAt: "2026-12-22T11:00:00.000Z" }),
        makeSession({ sessionId: "chat-2", title: "Brand new chat", updatedAt: "2026-12-22T11:30:00.000Z" }),
      ],
    );

    expect(merged).toHaveLength(2);
    expect(merged[0]?.id).toBe("chat-2");
    expect(merged[1]?.id).toBe("sess-1");
    expect(merged[1]?.status).toBe("running");
  });

  it("keeps which chat started a live chat", () => {
    const merged = mergeSidebarSessions(
      [],
      [makeSession({ sessionId: "chat-3", parentSessionId: "chat-2" })],
    );
    expect(merged[0]?.parentId).toBe("chat-2");
  });

  it("leaves an archived live chat out of the sidebar", () => {
    const merged = mergeSidebarSessions(
      [],
      [makeSession({ sessionId: "chat-9", archivedAt: "2026-12-23T00:00:00.000Z" })],
    );
    expect(merged).toEqual([]);
  });

  it("does not resurrect archived imported sessions when hydrated in live chat map", () => {
    const merged = mergeSidebarSessions(
      [
        {
          id: "sess-archived",
          workspaceId: "ws-1",
          provider: "claude",
          nativeId: "nat-arch",
          cwd: "/repo",
          title: "Archived session",
          firstPromptPreview: null,
          lastPromptPreview: null,
          updatedAt: "2026-12-22T10:00:00.000Z",
          importedAt: "2026-12-22T10:05:00.000Z",
          archivedAt: "2026-12-22T11:00:00.000Z",
          messageCount: 2,
          transcriptTruncated: false,
        },
      ],
      [makeSession({ sessionId: "sess-archived", title: "Archived session" })],
    );

    expect(merged).toEqual([]);
  });

  it("ignores stale HTTP session snapshots with lower revision than live WS state", () => {
    const current = {
      "chat-1": makeSession({ revision: 10, status: "error", error: "binary_not_found" }),
    };
    const staleHttp = makeSession({ revision: 2, status: "running", error: null });
    const merged = mergeNewerSessionSnapshot(current, staleHttp);
    expect(merged["chat-1"]?.status).toBe("error");
    expect(merged["chat-1"]?.revision).toBe(10);
  });

  it("replaces stale pre-crash revisions on daemon boot change, preserves hydrated messages on hello summary, and deduplicates equal-revision deltas", () => {
    // F37: boot change resets revision cleanly
    const postCrash = replaceSessionsForBootChange([
      makeSession({ sessionId: "chat-1", revision: 1, status: "idle", messages: [] }),
    ]);
    expect(postCrash["chat-1"]?.status).toBe("idle");
    expect(postCrash["chat-1"]?.revision).toBe(1);

    // F38: hello summary (messages: []) preserves already-hydrated messages on normal reconnect
    const hydrated = {
      "chat-1": makeSession({
        revision: 4,
        messages: [
          {
            id: "m1",
            role: "assistant",
            text: "Hello",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: false,
            toolCalls: [],
          },
        ],
      }),
    };
    const afterSummary = mergeNewerSessionSnapshot(
      hydrated,
      makeSession({ revision: 5, status: "idle", messages: [] }),
      { isSummary: true },
    );
    expect(afterSummary["chat-1"]?.messages).toHaveLength(1);
    expect(afterSummary["chat-1"]?.revision).toBe(5);

    // F44: delta with equal revision is ignored (no duplicate text)
    const afterDupDelta = applyChatWsEvent(afterSummary, {
      type: "chat_turn_delta",
      sessionId: "chat-1",
      turnId: "turn-1",
      messageId: "m1",
      delta: "Hello",
      revision: 5,
    });
    expect(afterDupDelta["chat-1"]?.messages[0]?.text).toBe("Hello");
  });

  it("prevents live WS deltas on unhydrated summary stubs from locking out HTTP hydration and preserves active unpersisted shell on boot change", () => {
    // F48 Case 2 + F64: hello installs an empty summary stub at rev 20; a live delta (rev 21) and
    // a stale pre-hello HTTP response (rev 15) arrive before post-hello HTTP hydration (rev 20)
    let map = mergeNewerSessionSnapshot(
      {},
      makeSession({ sessionId: "chat-2", revision: 20, status: "running", messages: [] }),
      { isSummary: true },
    );
    map = applyChatWsEvent(map, {
      type: "chat_turn_delta",
      sessionId: "chat-2",
      turnId: "turn-2",
      messageId: "m-live",
      delta: " +live",
      revision: 21,
    });
    // Stub revision stays pinned at helloRev (20) while stale
    expect(map["chat-2"]?.revision).toBe(20);

    // Pre-hello stale HTTP snapshot (rev 15 < 20) MUST be ignored without clearing messagesStale
    map = mergeNewerSessionSnapshot(
      map,
      makeSession({
        sessionId: "chat-2",
        revision: 15,
        status: "running",
        messages: [
          {
            id: "m-live",
            role: "assistant",
            text: "Stale rev15",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: true,
            toolCalls: [],
          },
        ],
      }),
    );
    expect(map["chat-2"]?.messages).toHaveLength(0);
    expect(map["chat-2"]?.messagesStale).toBe(true);

    // chat_turn_finished@22 arriving before HTTP@20 is also buffered without dropping delta@21
    map = applyChatWsEvent(map, {
      type: "chat_turn_finished",
      sessionId: "chat-2",
      turnId: "turn-2",
      status: "completed",
      revision: 22,
    });
    expect(map["chat-2"]?.revision).toBe(20);

    // Genuine post-hello HTTP hydration (rev 20 >= 20) installs transcript and replays rev 21 + rev 22
    map = mergeNewerSessionSnapshot(
      map,
      makeSession({
        sessionId: "chat-2",
        revision: 20,
        status: "running",
        messages: [
          {
            id: "m-live",
            role: "assistant",
            text: "Full transcript",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: true,
            toolCalls: [],
          },
        ],
      }),
    );
    expect(map["chat-2"]?.revision).toBe(22);
    expect(map["chat-2"]?.status).toBe("idle");
    expect(map["chat-2"]?.messages[0]?.text).toBe("Full transcript +live");
    expect(map["chat-2"]?.messages[0]?.streaming).toBe(false);

    // F65: sliding tail window keeps newest deltas when >200 background events arrive while stale
    let bg = mergeNewerSessionSnapshot(
      {},
      makeSession({ sessionId: "chat-bg", revision: 100, status: "running", messages: [] }),
      { isSummary: true },
    );
    for (let r = 101; r <= 352; r += 1) {
      bg = applyChatWsEvent(bg, {
        type: "chat_turn_delta",
        sessionId: "chat-bg",
        turnId: "turn-bg",
        messageId: "m-bg",
        delta: ` d${r}`,
        revision: r,
      });
    }
    bg = mergeNewerSessionSnapshot(
      bg,
      makeSession({
        sessionId: "chat-bg",
        revision: 350,
        status: "running",
        messages: [
          {
            id: "m-bg",
            role: "assistant",
            text: "base@350",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: true,
            toolCalls: [],
          },
        ],
      }),
    );
    expect(bg["chat-bg"]?.revision).toBe(352);
    expect(bg["chat-bg"]?.messages[0]?.text).toBe("base@350 d351 d352");

    // F48 Case 3: boot change preserves active unpersisted imported session shell at revision 0
    const afterBoot = replaceSessionsForBootChange([], map, "chat-2");
    expect(afterBoot["chat-2"]).toBeDefined();
    expect(afterBoot["chat-2"]?.revision).toBe(0);
    expect(afterBoot["chat-2"]?.status).toBe("idle");
  });

  it("does not splice live deltas onto stale pre-disconnect messages during mid-turn same-boot WS reconnect", () => {
    // F48 mid-turn reconnect: client had hydrated messages at rev 50
    let map: Record<string, ReturnType<typeof makeSession>> = {
      "chat-1": makeSession({
        sessionId: "chat-1",
        revision: 50,
        status: "running",
        messages: [
          {
            id: "a1",
            role: "assistant",
            text: "Step 1: ",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: true,
            toolCalls: [],
          },
        ],
      }),
    };

    // WS reconnects to same daemon with summary at rev 100 (messages: [])
    map = mergeNewerSessionSnapshot(
      map,
      makeSession({ sessionId: "chat-1", revision: 100, status: "running", messages: [] }),
      { isSummary: true },
    );

    // While fetchChatSession is in flight, live delta rev 101 arrives for existing messageId "a1"
    map = applyChatWsEvent(map, {
      type: "chat_turn_delta",
      sessionId: "chat-1",
      turnId: "turn-1",
      messageId: "a1",
      delta: "Step 5: deploy.",
      revision: 101,
    });

    // Must NOT splice "Step 5: deploy." onto stale "Step 1: " or bump revision past 100
    expect(map["chat-1"]?.messages[0]?.text).toBe("Step 1: ");
    expect(map["chat-1"]?.revision).toBe(100);

    // Full HTTP hydration resolves at rev 100 -> replaces stale messages AND replays buffered rev 101 cleanly!
    map = mergeNewerSessionSnapshot(
      map,
      makeSession({
        sessionId: "chat-1",
        revision: 100,
        status: "running",
        messages: [
          {
            id: "a1",
            role: "assistant",
            text: "Step 1: Step 2: Step 3: Step 4: ",
            timestamp: "2026-12-22T10:00:00.000Z",
            streaming: true,
            toolCalls: [],
          },
        ],
      }),
    );

    expect(map["chat-1"]?.revision).toBe(101);
    expect(map["chat-1"]?.messages[0]?.text).toBe(
      "Step 1: Step 2: Step 3: Step 4: Step 5: deploy.",
    );

    // Subsequent live delta rev 102 streams normally without re-buffering
    map = applyChatWsEvent(map, {
      type: "chat_turn_delta",
      sessionId: "chat-1",
      turnId: "turn-1",
      messageId: "a1",
      delta: " Done.",
      revision: 102,
    });
    expect(map["chat-1"]?.revision).toBe(102);
    expect(map["chat-1"]?.messages[0]?.text).toBe(
      "Step 1: Step 2: Step 3: Step 4: Step 5: deploy. Done.",
    );
  });

  it("clears a quota wait as soon as its turn finishes or the daemon restarts", () => {
    const waiting = makeSession({
      sessionId: "chat-1",
      revision: 5,
      status: "waiting_for_quota",
      quotaWait: {
        waitToken: "wait-1",
        turnId: "turn-1",
        provider: "claude",
        targetAccountId: "work",
        targetAccountLabel: "Work",
        resumeAt: "2026-12-23T12:00:00.000Z",
        startedAt: "2026-12-23T11:00:00.000Z",
      },
    });
    const finished = applyChatWsEvent(
      { "chat-1": waiting },
      {
        type: "chat_turn_finished",
        sessionId: "chat-1",
        turnId: "turn-1",
        status: "cancelled",
        revision: 6,
      },
    );
    expect(finished["chat-1"]?.quotaWait).toBeNull();

    const restarted = replaceSessionsForBootChange([], { "chat-1": waiting }, "chat-1");
    expect(restarted["chat-1"]?.quotaWait).toBeNull();
  });
});

it("distinguishes unassigned chats from legacy chats in the same execution directory", () => {
  const live = makeSession({ projectId: null, sessionId: "recent" });
  const rows = mergeSidebarSessions([], [live, makeSession()]);
  expect(rows.find(r => r.id === "recent")?.projectId).toBeNull();
  expect(rows.find(r => r.id === "chat-1")?.projectId).toBe("ws-1");
});

it("prioritizes live activity over the last sidebar outcome", () => {
  const status = (overrides: Partial<ChatSessionState>) =>
    sidebarStatus(mergeSidebarSessions([], [makeSession({ sidebarOutcome: "done", ...overrides })])[0]!);
  expect(status({ status: "idle" })).toBe("done");
  expect(status({ status: "idle", sidebarOutcome: undefined })).toBe("idle");
  expect(status({ status: "idle", sidebarOutcome: "waiting" })).toBe("active");
  expect(status({ status: "waiting_permission" })).toBe("needs_input");
  expect(status({ status: "waiting_for_quota" })).toBe("waiting");
  expect(sidebarStatus({ status: "waiting_for_quota", pendingPermissionCount: 1 })).toBe("needs_input");
  expect(sidebarStatus({ status: "idle", sidebarOutcome: "waiting", pendingPermissionCount: 0, archivedAt: "2027-01-02T00:00:00.000Z" })).toBe("idle");
  expect(status({ status: "running" })).toBe("active");
  expect(status({ status: "error" })).toBe("failed");
  expect(status({ status: "error", sidebarOutcome: "waiting" })).toBe("failed");
});

it("shows permissions on an unopened chat without outrunning transcript hydration", () => {
  let state = mergeNewerSessionSnapshot({}, makeSession({ messages: [] }), { isSummary: true });
  state = applyChatWsEvent(state, {
    type: "chat_permission_requested",
    revision: 6,
    permission: {
      id: "perm-1",
      sessionId: "chat-1",
      turnId: "turn-1",
      toolName: "Bash",
      summary: "Run pnpm test",
      command: "pnpm test",
      createdAt: "2026-12-22T11:00:02.000Z",
      status: "pending",
    },
  });
  expect(state["chat-1"]?.status).toBe("waiting_permission");
  expect(state["chat-1"]?.pendingPermissions).toHaveLength(1);

  state = applyChatWsEvent(state, {
    type: "chat_permission_resolved",
    revision: 7,
    sessionId: "chat-1",
    permissionId: "perm-1",
    decision: "allow_once",
  });
  expect(state["chat-1"]?.pendingPermissions).toHaveLength(0);
  expect(state["chat-1"]?.status).toBe("running");

  expect(state["chat-1"]?.revision).toBe(5);
  state = mergeNewerSessionSnapshot(state, makeSession());
  expect(state["chat-1"]?.revision).toBe(7);
  expect(state["chat-1"]?.pendingPermissions).toHaveLength(0);
});

it("applies chat_thought and chat_plan updates onto the target assistant message", () => {
  let state = mergeNewerSessionSnapshot(
    {},
    makeSession({
      sessionId: "chat-1",
      revision: 1,
      status: "running",
      messages: [
        {
          id: "a1",
          role: "assistant",
          text: "",
          timestamp: "2026-12-22T10:00:00.000Z",
          streaming: true,
          toolCalls: [],
        },
      ],
    }),
  );

  state = applyChatWsEvent(state, {
    type: "chat_thought",
    sessionId: "chat-1",
    turnId: "turn-1",
    messageId: "a1",
    thought: { id: "th-1", text: "First idea", done: false },
    revision: 2,
  });
  state = applyChatWsEvent(state, {
    type: "chat_thought",
    sessionId: "chat-1",
    turnId: "turn-1",
    messageId: "a1",
    thought: { id: "th-1", text: "First idea refined", done: true },
    revision: 3,
  });
  state = applyChatWsEvent(state, {
    type: "chat_plan",
    sessionId: "chat-1",
    turnId: "turn-1",
    messageId: "a1",
    plan: {
      entries: [
        { content: "Inspect logs", status: "completed" },
        { content: "Fix parser", status: "in_progress" },
      ],
    },
    revision: 4,
  });

  expect(state["chat-1"]?.revision).toBe(4);
  expect(state["chat-1"]?.messages[0]?.thoughts).toEqual([
    { id: "th-1", text: "First idea refined", done: true },
  ]);
  expect(state["chat-1"]?.messages[0]?.plan?.entries).toHaveLength(2);
});
