/**
 * Decides what the user is told about: chats that finish, fail or wait for permission, the
 * results of scheduled runs, and messages that agents write. Nothing is said about a chat that is
 * on screen; a permission request that arrives there is told later if it is still open once the chat
 * has been left. A chat another agent started is only reported when it has waited for permission
 * long enough that no agent seems to be going to answer.
 */
import type { Schedule, ScheduleRun } from "@gomsoon/protocol";
import { clip, oneLine } from "../agent-tools/notifications.js";
import type { ChatRuntimeEvent } from "../chat/chat-runtime.js";
import type { Notification, NotificationChannel, NotificationDelivery } from "./types.js";

const MAX_TITLE_CHARS = 120;
const MAX_PREVIEW_CHARS = 220;
/**
 * How long the parent agent has to answer a permission request before the user is told, and how
 * often an open request is looked at again while its chat is on screen.
 */
const PERMISSION_WAIT_MS = 60_000;
/** A chat's agent may write one message in this long. */
const AGENT_MESSAGE_GAP_MS = 60_000;

export type AgentMessageResult =
  | { status: "sent" }
  | { status: "suppressed"; reason: "on_screen" | "started_by_agent" | "turned_off" }
  | { status: "not_sent"; reason: string };

export type PluginMessageResult =
  | { status: "sent" }
  | { status: "suppressed"; reason: "on_screen" | "turned_off" }
  | { status: "not_sent"; reason: string };

interface NotifiedChat {
  title: string;
  parentSessionId?: string;
  pendingPermissions: ReadonlyArray<{ id: string; summary?: string; command?: string }>;
  messages?: ReadonlyArray<{ role: string; text: string }>;
}

export interface NotificationCenterOptions {
  channels: NotificationChannel[];
  chat(sessionId: string): NotifiedChat | null;
  /** Whether the chat carries a scheduled run that has not ended. */
  isRunChat(sessionId: string): boolean;
  /** Whether the chat still waits to hear from agents it started. */
  isAwaiting(sessionId: string): boolean;
  now?: () => number;
  /** Tests shorten the minute a permission request is given. */
  permissionWaitMs?: number;
}

/** One line of at most `max` characters. */
const shorten = (text: string, max: number) => {
  const line = oneLine(text).trim();
  // A cut must not leave half of a character behind.
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : line;
};

/** The words of a reply, without the markdown around them. */
const preview = (markdown: string) =>
  shorten(
    markdown
      .replace(/```[^\n]*/g, "")
      .replace(/^ {0,3}#{1,6} +/gm, "")
      .replace(/\*\*|`/g, ""),
    MAX_PREVIEW_CHARS,
  );

const withDetail = (status: string, detail: string | undefined) => {
  const words = preview(detail ?? "");
  return words ? `${status}: ${words}` : status;
};

const lastReply = (chat: NotifiedChat | null) =>
  chat?.messages?.findLast((message) => message.role === "assistant")?.text;

export class NotificationCenter {
  /** The chat each connected client has on screen. */
  private readonly presence = new Map<object, string>();
  /** When each chat's agent last had a message delivered. */
  private readonly messagedAt = new Map<string, number>();
  /** Chats whose latest turn the user stopped. */
  private readonly stopped = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Permission requests the user has been told about. */
  private readonly reported = new Set<string>();
  /** Chats with an open request that arrived while they were on screen. */
  private readonly unseen = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: NotificationCenterOptions) {}

  setPresence(client: object, chatId: string | null): void {
    if (chatId) this.presence.set(client, chatId);
    else this.presence.delete(client);
  }

  removeClient(client: object): void {
    this.presence.delete(client);
  }

  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.unseen.clear();
  }

  private onScreen(chatId: string): boolean {
    return [...this.presence.values()].includes(chatId);
  }

  onChatEvent(event: ChatRuntimeEvent): void {
    if (event.type === "chat_turn_finished") {
      if (event.status === "cancelled") {
        this.stopped.add(event.sessionId);
        return;
      }
      this.stopped.delete(event.sessionId);
      const failed = event.status === "error";
      // A run is reported once, by its result.
      if (this.options.isRunChat(event.sessionId)) return;
      if (!failed && this.options.isAwaiting(event.sessionId)) return;
      const chat = this.options.chat(event.sessionId);
      if (!chat || chat.parentSessionId) return;
      if (failed) this.aboutChat(event.sessionId, chat, "failed", "Failed");
      else {
        const body = withDetail("Finished", lastReply(chat));
        this.aboutChat(event.sessionId, chat, "finished", body);
      }
    } else if (event.type === "chat_permission_requested") {
      const { sessionId, id } = event.permission;
      const chat = this.options.chat(sessionId);
      if (!chat) return;
      if (chat.parentSessionId) this.watchChildRequest(sessionId, id);
      // The requests queued behind the first one are answered on the same visit.
      else if (chat.pendingPermissions.length <= 1) this.aboutRequest(sessionId, chat);
    } else if (event.type === "chat_permission_resolved") {
      // One that was queued behind it is now what the chat waits on.
      const chat = this.options.chat(event.sessionId);
      const next = chat?.pendingPermissions[0];
      if (!chat || !next) return;
      if (chat.parentSessionId) this.watchChildRequest(event.sessionId, next.id);
      else this.aboutRequest(event.sessionId, chat);
    }
  }

  /** The parent agent is told at once; the user only if the request is still open later. */
  private watchChildRequest(chatId: string, requestId: string): void {
    // A new wait starts its own minute; an older look would cut it short.
    if (this.options.chat(chatId)?.pendingPermissions[0]?.id === requestId) this.stopLooking(chatId);
    this.later(() => {
      const chat = this.options.chat(chatId);
      if (chat?.pendingPermissions[0]?.id === requestId) this.aboutRequest(chatId, chat);
    });
  }

  private stopLooking(chatId: string): void {
    const timer = this.unseen.get(chatId);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(timer);
    this.unseen.delete(chatId);
  }

  private aboutRequest(chatId: string, chat: NotifiedChat): void {
    this.stopLooking(chatId);
    // Being on screen is not an answer: the user may have walked away from it.
    if (this.onScreen(chatId)) {
      this.unseen.set(
        chatId,
        this.later(() => {
          this.unseen.delete(chatId);
          const now = this.options.chat(chatId);
          if (now?.pendingPermissions.length) this.aboutRequest(chatId, now);
        }),
      );
      return;
    }
    const request = chat.pendingPermissions[0];
    if (request) {
      if (this.reported.has(request.id)) return;
      this.reported.add(request.id);
    }
    const body = withDetail("Waiting for permission", request?.command ?? request?.summary);
    this.aboutChat(chatId, chat, "permission", body);
  }

  private later(run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, this.options.permissionWaitMs ?? PERMISSION_WAIT_MS);
    timer.unref?.();
    this.timers.add(timer);
    return timer;
  }

  private aboutChat(
    chatId: string,
    chat: NotifiedChat,
    kind: Notification["kind"],
    body: string,
  ): void {
    if (this.onScreen(chatId)) return;
    void this.deliver({
      kind,
      title: shorten(chat.title, MAX_TITLE_CHARS),
      body,
      target: { type: "chat", chatId },
    });
  }

  onRunFinished(schedule: Schedule, run: ScheduleRun): void {
    const failed = run.status === "failed";
    const chatId = run.sessionId;
    if (chatId && (this.onScreen(chatId) || (failed && this.stopped.has(chatId)))) return;
    const name = schedule.name ?? schedule.prompt.split("\n", 1)[0]!;
    void this.deliver({
      kind: failed ? "failed" : "finished",
      title: shorten(name, MAX_TITLE_CHARS),
      body: failed
        ? "Scheduled run failed"
        : withDetail("Scheduled run finished", chatId ? lastReply(this.options.chat(chatId)) : ""),
      target: chatId ? { type: "chat", chatId } : { type: "schedule", scheduleId: schedule.id },
    });
  }

  async notifyFromAgent(
    chatId: string,
    message: { title: string; body: string },
  ): Promise<AgentMessageResult> {
    if (this.options.chat(chatId)?.parentSessionId) {
      return { status: "suppressed", reason: "started_by_agent" };
    }
    if (this.onScreen(chatId)) return { status: "suppressed", reason: "on_screen" };
    if (this.turnedOff("agent_message")) return { status: "suppressed", reason: "turned_off" };
    const now = (this.options.now ?? Date.now)();
    const last = this.messagedAt.get(chatId);
    if (last !== undefined && now - last < AGENT_MESSAGE_GAP_MS) {
      return { status: "not_sent", reason: "This chat sent a notification less than a minute ago" };
    }
    // Taken before sending, so that two calls at once cannot both pass.
    this.messagedAt.set(chatId, now);
    const delivery = await this.deliver({
      kind: "agent_message",
      title: message.title,
      body: message.body,
      target: { type: "chat", chatId },
    });
    if (delivery.sent) return { status: "sent" };
    if (last === undefined) this.messagedAt.delete(chatId);
    else this.messagedAt.set(chatId, last);
    return { status: "not_sent", reason: delivery.reason };
  }

  /** A plugin's message. How often a plugin may send is limited by the caller. */
  async notifyFromPlugin(message: {
    title: string;
    body: string;
    agentId?: string;
  }): Promise<PluginMessageResult> {
    if (message.agentId && this.onScreen(message.agentId)) {
      return { status: "suppressed", reason: "on_screen" };
    }
    if (this.turnedOff("plugin_message")) return { status: "suppressed", reason: "turned_off" };
    const delivery = await this.deliver({
      kind: "plugin_message",
      title: message.title,
      body: message.body,
      ...(message.agentId ? { target: { type: "chat", chatId: message.agentId } } : {}),
    });
    return delivery.sent ? { status: "sent" } : { status: "not_sent", reason: delivery.reason };
  }

  /** For the settings page, to show whether the system lets notifications through. */
  sendTest(): Promise<NotificationDelivery> {
    return this.deliver({ kind: "test", title: "Gomsoon", body: "Notifications work on this Mac." });
  }

  /** There is a way to reach the user, and the user has switched this kind off on all of them. */
  private turnedOff(kind: Notification["kind"]): boolean {
    const { channels } = this.options;
    return channels.length > 0 && !channels.some((channel) => channel.wants(kind));
  }

  /** Sent when any channel took it. */
  private async deliver(notification: Notification): Promise<NotificationDelivery> {
    if (this.turnedOff(notification.kind)) {
      return { sent: false, reason: "Notifications are turned off" };
    }
    const channels = this.options.channels.filter((channel) => channel.wants(notification.kind));
    const results = await Promise.all(
      channels.map(async (channel): Promise<NotificationDelivery> => {
        try {
          return await channel.send(notification);
        } catch (error) {
          return { sent: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    if (results.some((result) => result.sent)) return { sent: true };
    const refused = results.find((result) => !result.sent);
    if (!refused) return { sent: false, reason: "This daemon has no way to show notifications" };
    // The reason names no chat content, so it is safe to log.
    console.warn(`[gomsoon] a notification was not sent: ${clip(refused.reason, 200)}`);
    return refused;
  }
}
