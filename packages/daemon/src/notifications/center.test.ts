import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  NotificationPreferencesSchema,
  type NotificationPreferences,
  type Schedule,
  type ScheduleRun,
} from "@gomsoon/protocol";
import type { ChatRuntimeEvent } from "../chat/chat-runtime.js";
import { NotificationCenter } from "./center.js";
import { preferredChannel, type Notification, type NotificationDelivery } from "./types.js";

interface Chat {
  title: string;
  parentSessionId?: string;
  pendingPermissions: Array<{ id: string; summary?: string; command?: string }>;
  messages?: Array<{ role: string; text: string }>;
}

function setup(
  options: {
    preferences?: Partial<NotificationPreferences>;
    delivery?: () => Promise<NotificationDelivery>;
    noChannel?: boolean;
  } = {},
) {
  const sent: Notification[] = [];
  const chats = new Map<string, Chat>([
    ["chat-1", { title: "Fix the parser", pendingPermissions: [] }],
    ["chat-child", { title: "Helper", parentSessionId: "chat-1", pendingPermissions: [] }],
  ]);
  const runChats = new Set<string>();
  const awaiting = new Set<string>();
  const clock = { now: 1_000_000 };
  const preferences = NotificationPreferencesSchema.parse(options.preferences ?? {});
  const channel = preferredChannel(
    {
      send: async (notification) => {
        sent.push(notification);
        return options.delivery ? options.delivery() : { sent: true };
      },
    },
    () => preferences,
  );
  const center = new NotificationCenter({
    channels: options.noChannel ? [] : [channel],
    chat: (id) => chats.get(id) ?? null,
    isRunChat: (id) => runChats.has(id),
    isAwaiting: (id) => awaiting.has(id),
    now: () => clock.now,
    permissionWaitMs: 60_000,
  });
  return { center, sent, chats, runChats, awaiting, preferences, clock };
}

const finished = (
  sessionId: string,
  status: "completed" | "cancelled" | "error" = "completed",
): ChatRuntimeEvent => ({
  type: "chat_turn_finished",
  sessionId,
  turnId: "turn-1",
  status,
  revision: 1,
});

const asked = (sessionId: string, id = "perm-1"): ChatRuntimeEvent => ({
  type: "chat_permission_requested",
  permission: {
    id,
    sessionId,
    turnId: "turn-1",
    toolName: "Bash",
    summary: "Run a command",
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "pending",
  },
  revision: 1,
});

const resolved = (sessionId: string, permissionId: string): ChatRuntimeEvent => ({
  type: "chat_permission_resolved",
  sessionId,
  permissionId,
  decision: "allow_once",
  revision: 1,
});

const message = { title: "Report ready", body: "Three items need a look." };

// Refused deliveries are logged; kept out of the test output.
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("chat notifications", () => {
  it("reports a failed turn and opens its chat", () => {
    const { center, sent } = setup();
    center.onChatEvent(finished("chat-1", "error"));
    expect(sent).toEqual([
      {
        kind: "failed",
        title: "Fix the parser",
        body: "Failed",
        target: { type: "chat", chatId: "chat-1" },
      },
    ]);
  });

  it("reports a finished turn only when that kind is on", () => {
    const off = setup();
    off.center.onChatEvent(finished("chat-1"));
    expect(off.sent).toEqual([]);

    const on = setup({ preferences: { finished: true } });
    on.center.onChatEvent(finished("chat-1"));
    expect(on.sent.map((n) => [n.kind, n.body])).toEqual([["finished", "Finished"]]);
  });

  it("says nothing about a turn that was stopped", () => {
    const { center, sent } = setup({ preferences: { finished: true } });
    center.onChatEvent(finished("chat-1", "cancelled"));
    expect(sent).toEqual([]);
  });

  it("does not call a chat finished while it waits for agents it started", () => {
    const { center, sent, awaiting } = setup({ preferences: { finished: true } });
    awaiting.add("chat-1");
    center.onChatEvent(finished("chat-1"));
    expect(sent).toEqual([]);
  });

  it("says nothing about a chat another agent started", () => {
    const { center, sent, chats } = setup({ preferences: { finished: true } });
    center.onChatEvent(finished("chat-child"));
    center.onChatEvent(finished("chat-child", "error"));
    expect(sent).toEqual([]);
  });

  it("reports the first request a chat waits on, not the ones queued behind it", () => {
    const { center, sent, chats } = setup();
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-1" }];
    center.onChatEvent(asked("chat-1"));
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-1" }, { id: "perm-2" }];
    center.onChatEvent(asked("chat-1"));
    expect(sent.map((n) => n.body)).toEqual(["Waiting for permission"]);
  });

  it("says nothing about the chat on screen until the client looks away or goes", () => {
    const { center, sent } = setup();
    const window = {};
    center.setPresence(window, "chat-1");
    center.onChatEvent(finished("chat-1", "error"));
    expect(sent).toEqual([]);

    center.setPresence(window, null);
    center.onChatEvent(finished("chat-1", "error"));
    center.setPresence(window, "chat-1");
    center.removeClient(window);
    center.onChatEvent(finished("chat-1", "error"));
    expect(sent).toHaveLength(2);
  });
});

describe("what a notification says", () => {
  it("shows the start of the answer, without the markdown around it", () => {
    const { center, sent, chats } = setup({ preferences: { finished: true } });
    chats.get("chat-1")!.messages = [
      { role: "user", text: "Fix it" },
      { role: "assistant", text: "## Done\n\nThe test **passes** now. See `parser.ts`." },
    ];
    center.onChatEvent(finished("chat-1"));
    expect(sent[0]!.body).toBe("Finished: Done The test passes now. See parser.ts.");
  });

  it("cuts a long answer at 220 characters and keeps names with underscores", () => {
    const { center, sent, chats } = setup({ preferences: { finished: true } });
    chats.get("chat-1")!.messages = [{ role: "assistant", text: `notify_user ${"x".repeat(300)}` }];
    center.onChatEvent(finished("chat-1"));
    const preview = sent[0]!.body.slice("Finished: ".length);
    expect(preview).toHaveLength(220);
    expect(preview.startsWith("notify_user ")).toBe(true);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("names what a chat asks to do", () => {
    const { center, sent, chats } = setup();
    chats.get("chat-1")!.pendingPermissions = [
      { id: "perm-1", summary: "Run a command", command: "pnpm up --latest" },
    ];
    center.onChatEvent(asked("chat-1"));
    expect(sent[0]!.body).toBe("Waiting for permission: pnpm up --latest");
  });

  it("keeps an error out of the body", () => {
    const { center, sent, chats } = setup();
    chats.get("chat-1")!.messages = [{ role: "assistant", text: "Error: secret path" }];
    center.onChatEvent(finished("chat-1", "error"));
    expect(sent[0]!.body).toBe("Failed");
  });
});

describe("a chat another agent started, waiting for permission", () => {
  const waiting = { id: "perm-1", summary: "Edit a file" };

  it("is reported once nobody has answered for a minute", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    chats.get("chat-child")!.pendingPermissions = [waiting];
    center.onChatEvent(asked("chat-child"));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([
      {
        kind: "permission",
        title: "Helper",
        body: "Waiting for permission: Edit a file",
        target: { type: "chat", chatId: "chat-child" },
      },
    ]);
  });

  it("stays quiet when answered in time, on screen, or after closing", async () => {
    vi.useFakeTimers();
    const answered = setup();
    answered.chats.get("chat-child")!.pendingPermissions = [waiting];
    answered.center.onChatEvent(asked("chat-child"));
    answered.chats.get("chat-child")!.pendingPermissions = [];

    const watched = setup();
    watched.chats.get("chat-child")!.pendingPermissions = [waiting];
    watched.center.onChatEvent(asked("chat-child"));
    watched.center.setPresence({}, "chat-child");

    const closed = setup();
    closed.chats.get("chat-child")!.pendingPermissions = [waiting];
    closed.center.onChatEvent(asked("chat-child"));
    closed.center.close();

    await vi.advanceTimersByTimeAsync(60_000);
    expect([...answered.sent, ...watched.sent, ...closed.sent]).toEqual([]);
  });

  it("counts the minute from a later request once it is the one waited on", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const chat = chats.get("chat-child")!;
    chat.pendingPermissions = [waiting];
    center.onChatEvent(asked("chat-child"));
    chat.pendingPermissions = [waiting, { id: "perm-2", summary: "Run tests" }];
    center.onChatEvent(asked("chat-child", "perm-2"));
    chat.pendingPermissions = [{ id: "perm-2", summary: "Run tests" }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((n) => n.body)).toEqual(["Waiting for permission: Run tests"]);
  });
});

describe("a permission request that arrived while the chat was on screen", () => {
  const waiting = { id: "perm-1", summary: "Edit a file" };

  it("is reported once the chat has been left and the request is still open", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const window = {};
    center.setPresence(window, "chat-1");
    chats.get("chat-1")!.pendingPermissions = [waiting];
    center.onChatEvent(asked("chat-1"));
    // Still there a minute later: nothing to say yet.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    center.setPresence(window, null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((n) => n.body)).toEqual(["Waiting for permission: Edit a file"]);
    // Said once.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent).toHaveLength(1);
  });

  it("reports the request that is waiting by then, and nothing once all are answered", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const window = {};
    center.setPresence(window, "chat-1");
    chats.get("chat-1")!.pendingPermissions = [waiting];
    center.onChatEvent(asked("chat-1"));
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-2", summary: "Run the build" }];
    center.removeClient(window);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.map((n) => n.body)).toEqual(["Waiting for permission: Run the build"]);

    center.setPresence(window, "chat-1");
    center.onChatEvent(asked("chat-1", "perm-2"));
    chats.get("chat-1")!.pendingPermissions = [];
    center.setPresence(window, null);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent).toHaveLength(1);
  });

  it("is not said twice when a newer request reports itself first", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const window = {};
    center.setPresence(window, "chat-1");
    chats.get("chat-1")!.pendingPermissions = [waiting];
    center.onChatEvent(asked("chat-1"));
    center.setPresence(window, null);
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-2", summary: "Run the build" }];
    center.onChatEvent(asked("chat-1", "perm-2"));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent.map((n) => n.body)).toEqual(["Waiting for permission: Run the build"]);
  });
});

describe("requests queued behind one another", () => {
  const first = { id: "perm-1", summary: "Edit a file" };
  const second = { id: "perm-2", summary: "Run the build" };
  const bodies = (sent: Notification[]) => sent.map((n) => n.body);

  it("takes up the next one once the first is answered", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const chat = chats.get("chat-1")!;
    chat.pendingPermissions = [first];
    center.onChatEvent(asked("chat-1"));
    chat.pendingPermissions = [first, second];
    center.onChatEvent(asked("chat-1", "perm-2"));
    expect(bodies(sent)).toEqual(["Waiting for permission: Edit a file"]);

    // Answered from the chat, which the user then leaves.
    const window = {};
    center.setPresence(window, "chat-1");
    chat.pendingPermissions = [second];
    center.onChatEvent(resolved("chat-1", "perm-1"));
    center.setPresence(window, null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodies(sent)).toEqual([
      "Waiting for permission: Edit a file",
      "Waiting for permission: Run the build",
    ]);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent).toHaveLength(2);
  });

  it("gives a parent agent its minute for the next one too", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const child = chats.get("chat-child")!;
    child.pendingPermissions = [first];
    center.onChatEvent(asked("chat-child"));
    child.pendingPermissions = [first, second];
    center.onChatEvent(asked("chat-child", "perm-2"));
    await vi.advanceTimersByTimeAsync(100_000);
    child.pendingPermissions = [second];
    center.onChatEvent(resolved("chat-child", "perm-1"));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(bodies(sent)[1]).toBe("Waiting for permission: Run the build");
  });

  it("does not report a child's request early or twice after it was looked at", async () => {
    vi.useFakeTimers();
    const { center, sent, chats } = setup();
    const child = chats.get("chat-child")!;
    const window = {};
    center.setPresence(window, "chat-child");
    child.pendingPermissions = [first];
    center.onChatEvent(asked("chat-child"));
    await vi.advanceTimersByTimeAsync(70_000);
    child.pendingPermissions = [];
    center.onChatEvent(resolved("chat-child", "perm-1"));
    await vi.advanceTimersByTimeAsync(40_000);
    child.pendingPermissions = [second];
    center.onChatEvent(asked("chat-child", "perm-2"));
    center.setPresence(window, null);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(bodies(sent)).toEqual(["Waiting for permission: Run the build"]);
  });
});

describe("the switches", () => {
  it("silence everything with the main one, and tell the agent", async () => {
    const { center, sent, chats } = setup({ preferences: { enabled: false, finished: true } });
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-1" }];
    center.onChatEvent(finished("chat-1"));
    center.onChatEvent(asked("chat-1"));
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "suppressed",
      reason: "turned_off",
    });
    await expect(center.sendTest()).resolves.toEqual({
      sent: false,
      reason: "Notifications are turned off",
    });
    expect(sent).toEqual([]);
  });

  it("turn agent messages off on their own", async () => {
    const { center, sent } = setup({ preferences: { agentMessages: false } });
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "suppressed",
      reason: "turned_off",
    });
    center.onChatEvent(finished("chat-1", "error"));
    expect(sent.map((n) => n.kind)).toEqual(["failed"]);
  });
});

describe("a test notification", () => {
  it("is sent even with a chat on screen, and opens none", async () => {
    const { center, sent } = setup();
    center.setPresence({}, "chat-1");
    await expect(center.sendTest()).resolves.toEqual({ sent: true });
    expect(sent).toEqual([
      { kind: "test", title: "Gomsoon", body: "Notifications work on this Mac." },
    ]);
  });
});

describe("scheduled runs", () => {
  const schedule = { id: "sch-0011223344556677", name: null, prompt: "Check the build\nthen report" };
  const run = (patch: Partial<ScheduleRun>) =>
    ({ status: "succeeded", sessionId: "chat-1", error: null, ...patch }) as ScheduleRun;

  it("leaves a run's chat to the run result, so it is reported once", () => {
    const { center, sent, runChats } = setup({ preferences: { finished: true } });
    runChats.add("chat-1");
    center.onChatEvent(finished("chat-1"));
    center.onChatEvent(finished("chat-1", "error"));
    center.onRunFinished(schedule as Schedule, run({}));
    expect(sent).toEqual([
      {
        kind: "finished",
        title: "Check the build",
        body: "Scheduled run finished",
        target: { type: "chat", chatId: "chat-1" },
      },
    ]);
  });

  it("still asks for permission from a run's chat", () => {
    const { center, sent, chats, runChats } = setup();
    runChats.add("chat-1");
    chats.get("chat-1")!.pendingPermissions = [{ id: "perm-1" }];
    center.onChatEvent(asked("chat-1"));
    expect(sent.map((n) => n.kind)).toEqual(["permission"]);
  });

  it("opens the schedule when a run failed before it had a chat", () => {
    const { center, sent } = setup();
    center.onRunFinished(
      { ...schedule, name: "Nightly check" } as Schedule,
      run({ status: "failed", sessionId: null, error: "Folder not found" }),
    );
    expect(sent).toEqual([
      {
        kind: "failed",
        title: "Nightly check",
        body: "Scheduled run failed",
        target: { type: "schedule", scheduleId: "sch-0011223344556677" },
      },
    ]);
  });

  it("does not report a run the user stopped as a failure", () => {
    const { center, sent, runChats } = setup();
    runChats.add("chat-1");
    center.onChatEvent(finished("chat-1", "cancelled"));
    center.onRunFinished(schedule as Schedule, run({ status: "failed", error: "The run was stopped" }));
    expect(sent).toEqual([]);
  });
});

describe("a message from an agent", () => {
  it("is sent even when finish notifications are off, and says so", async () => {
    const { center, sent } = setup({
      preferences: { finished: false, failed: false, permission: false },
    });
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({ status: "sent" });
    expect(sent).toEqual([
      { kind: "agent_message", ...message, target: { type: "chat", chatId: "chat-1" } },
    ]);
  });

  it("is suppressed while the chat is on screen", async () => {
    const { center, sent } = setup();
    center.setPresence({}, "chat-1");
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "suppressed",
      reason: "on_screen",
    });
    expect(sent).toEqual([]);
  });

  it("is suppressed for an agent another agent started", async () => {
    const { center, sent } = setup();
    await expect(center.notifyFromAgent("chat-child", message)).resolves.toEqual({
      status: "suppressed",
      reason: "started_by_agent",
    });
    expect(sent).toEqual([]);
  });

  it("is not reported as sent when nothing can show it", async () => {
    const { center } = setup({ noChannel: true });
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "not_sent",
      reason: "This daemon has no way to show notifications",
    });
  });

  it("is not reported as sent when delivery fails or throws", async () => {
    const refused = setup({ delivery: async () => ({ sent: false, reason: "Not allowed" }) });
    await expect(refused.center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "not_sent",
      reason: "Not allowed",
    });

    const broken = setup({
      delivery: async () => {
        throw new Error("boom");
      },
    });
    await expect(broken.center.notifyFromAgent("chat-1", message)).resolves.toEqual({
      status: "not_sent",
      reason: "boom",
    });
  });

  it("is limited to one a minute from each chat", async () => {
    const { center, sent, clock, chats } = setup();
    chats.set("chat-2", { title: "Other", pendingPermissions: [] });
    const both = await Promise.all([
      center.notifyFromAgent("chat-1", message),
      center.notifyFromAgent("chat-1", message),
    ]);
    expect(both.map((r) => r.status)).toEqual(["sent", "not_sent"]);
    await expect(center.notifyFromAgent("chat-2", message)).resolves.toEqual({ status: "sent" });

    clock.now += 60_000;
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({ status: "sent" });
    expect(sent).toHaveLength(3);
  });

  it("does not use up that minute when nothing was sent", async () => {
    let works = false;
    const { center } = setup({
      delivery: async () => (works ? { sent: true } : { sent: false, reason: "Not allowed" }),
    });
    await center.notifyFromAgent("chat-1", message);
    works = true;
    await expect(center.notifyFromAgent("chat-1", message)).resolves.toEqual({ status: "sent" });
  });
});
