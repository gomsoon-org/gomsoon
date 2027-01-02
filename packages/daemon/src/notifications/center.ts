/**
 * Decides what the user is told about: chats that finish, fail or wait for permission, the
 * results of scheduled runs, and messages that agents write. Nothing is said about a chat that is
 * on screen; a permission request that arrives there is told later if it is still open once the chat
 * has been left. A chat another agent started is only reported when it has waited for permission
 * long enough that no agent seems to be going to answer.
 *
 * Phones skip notifications while the user is at the Mac when their `onlyWhenAway` preference is
 * enabled (the default), and receive them immediately otherwise. What was opened or answered is
 * taken back from the phones that already show it.
 */
import { randomUUID } from "node:crypto";
import { maskSecrets, type Schedule, type ScheduleRun } from "@gomsoon/protocol";
import { clip, oneLine } from "../agent-tools/notifications.js";
import type { ChatRuntimeEvent } from "../chat/chat-runtime.js";
import { type Phones, type Seen } from "./phones.js";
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
  loopPause?: { id: string } | null;
  messages?: ReadonlyArray<{ role: string; text: string }>;
}

export interface NotificationCenterOptions {
  channels: NotificationChannel[];
  phones?: Pick<Phones, "registered" | "wants" | "send" | "settle">;
  /** Whether the user is at this Mac right now. */
  userIsHere?(): boolean;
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
    maskSecrets(
      markdown
        .replace(/```[^\n]*/g, "")
        .replace(/^ {0,3}#{1,6} +/gm, "")
        .replace(/\*\*|`/g, ""),
    ),
    MAX_PREVIEW_CHARS,
  );

const withDetail = (status: string, detail: string | undefined) => {
  const words = preview(detail ?? "");
  return words ? `${status}: ${words}` : status;
};

const lastReply = (chat: NotifiedChat | null) =>
  chat?.messages?.findLast((message) => message.role === "assistant")?.text;

export class NotificationCenter {
  /** The chat each connected client has on screen, and whether that is the screen of this Mac. */
  private readonly presence = new Map<object, { chatId: string; onMac: boolean }>();
  /** When each chat's agent last had a message delivered. */
  private readonly messagedAt = new Map<string, number>();
  /** Chats whose latest turn the user stopped. */
  private readonly stopped = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Permission requests the user has been told about, and their chats. */
  private readonly reported = new Map<string, string>();
  /** Chats with an open request that arrived while they were on screen. */
  private readonly unseen = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: NotificationCenterOptions) {}

  /** `deviceId` names the phone when the client is one. */
  setPresence(client: object, chatId: string | null, deviceId?: string): void {
    if (chatId) {
      this.presence.set(client, { chatId, onMac: deviceId === undefined });
      this.settle({ chatId }, deviceId);
    } else this.presence.delete(client);
  }

  removeClient(client: object): void {
    this.presence.delete(client);
  }

  /** Kept for desktop-bridge compatibility; alerts emitted while at the Mac are not replayed. */
  userLeft(): void {}

  close(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.unseen.clear();
  }

  /** The user has seen these, so no phone needs to say them any more. */
  private settle(seen: Seen, seenOn?: string): void {
    void this.options.phones?.settle(seen, seenOn);
  }

  onScreen(chatId: string): boolean {
    // A chat stays open on a Mac that is locked.
    const atMac = this.options.userIsHere?.() ?? true;
    return [...this.presence.values()].some(
      (shown) => shown.chatId === chatId && (atMac || !shown.onMac),
    );
  }

  onChatEvent(event: ChatRuntimeEvent): void {
    if (event.type === "chat_turn_finished") {
      // A turn that is over asks for nothing any more, except an active loop-guard pause.
      const chatState = this.options.chat(event.sessionId);
      const open = chatState?.pendingPermissions ?? [];
      const activeLoopPauseId = chatState?.loopPause?.id;
      for (const [requestId, chatId] of this.reported) {
        if (
          chatId === event.sessionId &&
          requestId !== activeLoopPauseId &&
          !open.some((request) => request.id === requestId)
        ) {
          this.answered(requestId);
        }
      }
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
      if (this.reported.has(event.permissionId)) this.answered(event.permissionId);
      // One that was queued behind it is now what the chat waits on.
      const chat = this.options.chat(event.sessionId);
      const next = chat?.pendingPermissions[0];
      if (!chat || !next) return;
      if (chat.parentSessionId) this.watchChildRequest(event.sessionId, next.id);
      else this.aboutRequest(event.sessionId, chat);
    } else if (event.type === "chat_loop_paused") {
      const chat = this.options.chat(event.sessionId);
      if (!chat) return;
      if (this.reported.has(event.pause.id)) return;
      this.reported.set(event.pause.id, event.sessionId);
      const header = `Paused after ${event.pause.consecutiveFailures} identical failures (${event.pause.toolName})`;
      const detail = event.pause.errorSnippet ?? event.pause.command ?? event.pause.summary;
      this.aboutChat(
        event.sessionId,
        chat,
        "permission",
        withDetail(header, detail),
        event.pause.id,
      );
    } else if (event.type === "chat_loop_resolved") {
      if (this.reported.has(event.pauseId)) this.answered(event.pauseId);
    }
  }

  private answered(requestId: string): void {
    this.reported.delete(requestId);
    this.settle({ requestId });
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
      this.reported.set(request.id, chatId);
    }
    const body = withDetail("Waiting for permission", request?.command ?? request?.summary);
    this.aboutChat(chatId, chat, "permission", body, request?.id);
  }

  private later(
    run: () => void,
    waitMs = this.options.permissionWaitMs ?? PERMISSION_WAIT_MS,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, waitMs);
    timer.unref?.();
    this.timers.add(timer);
    return timer;
  }

  private aboutChat(
    chatId: string,
    chat: NotifiedChat,
    kind: Notification["kind"],
    body: string,
    requestId?: string,
  ): void {
    if (this.onScreen(chatId)) return;
    void this.deliver({
      kind,
      title: shorten(chat.title, MAX_TITLE_CHARS),
      body,
      target: { type: "chat", chatId },
      ...(requestId ? { requestId } : {}),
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

  private atMac(): boolean {
    return this.options.userIsHere?.() ?? false;
  }

  /** There is a way to reach the user, and the user has switched this kind off on all of them. */
  private turnedOff(kind: Notification["kind"]): boolean {
    const { channels, phones } = this.options;
    if (channels.length === 0 && !phones?.registered()) return false;
    return !channels.some((channel) => channel.wants(kind)) && !this.phonesWant(kind);
  }

  /** A test is about the place it was asked for from. */
  private phonesWant(kind: Notification["kind"], atMac = this.atMac()): boolean {
    return kind !== "test" && (this.options.phones?.wants(kind, { atMac }) ?? false);
  }

  /** Sent when it was shown on the Mac or a phone's push service took it. */
  private async deliver(content: Omit<Notification, "id">): Promise<NotificationDelivery> {
    const atMac = this.atMac();
    if (this.turnedOff(content.kind)) {
      return { sent: false, reason: "Notifications are turned off" };
    }
    const notification = {
      ...content,
      title: maskSecrets(content.title),
      body: maskSecrets(content.body),
      id: randomUUID(),
    };
    const { phones } = this.options;
    const sendToPhones = Boolean(phones && this.phonesWant(notification.kind, atMac));
    const onMac = await this.showOnMac(notification);
    if (!sendToPhones || !phones) return this.logged(onMac);
    if (onMac.sent) {
      void phones.send(notification, { atMac }).then((delivery) => this.logged(delivery));
      return onMac;
    }
    // Only these wait for the answer.
    const awaited = notification.kind === "agent_message" || notification.kind === "plugin_message";
    return this.logged(await phones.send(notification, { awaited, atMac }));
  }

  private logged(delivery: NotificationDelivery): NotificationDelivery {
    // The reason names no chat content, so it is safe to log.
    if (!delivery.sent) {
      console.warn(`[gomsoon] a notification was not sent: ${clip(delivery.reason, 200)}`);
    }
    return delivery;
  }

  private async showOnMac(notification: Notification): Promise<NotificationDelivery> {
    const channels = this.options.channels.filter((channel) => channel.wants(notification.kind));
    const results = await Promise.all(
      channels.map(async (channel): Promise<NotificationDelivery> => {
        try {
          return await channel.send(notification, () => this.settle({ id: notification.id }));
        } catch (error) {
          return { sent: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    if (results.some((result) => result.sent)) return { sent: true };
    const refused = results.find((result) => !result.sent);
    return refused ?? { sent: false, reason: "This daemon has no way to show notifications" };
  }
}
