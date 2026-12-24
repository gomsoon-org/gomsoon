/**
 * What is sent to the user and the ways it can reach them. The Mac app is one way; a paired
 * phone would be another, added as one more channel.
 */
import type {
  NotificationDelivery,
  NotificationPreferences,
  NotificationTarget,
} from "@gomsoon/protocol";

export type { NotificationDelivery, NotificationTarget } from "@gomsoon/protocol";

/** `agent_message` is what an agent writes itself; the daemon writes the others. */
export type NotificationKind =
  | "finished"
  | "failed"
  | "permission"
  | "agent_message"
  | "plugin_message"
  | "test";

export interface Notification {
  kind: NotificationKind;
  title: string;
  body: string;
  /** Absent for a test, which only brings the app forward. */
  target?: NotificationTarget;
}

export interface NotificationSender {
  /** Resolves `sent` only once the system has taken the notification. */
  send(notification: Notification): Promise<NotificationDelivery>;
}

export interface NotificationChannel extends NotificationSender {
  /** Whether the user wants this kind through this channel. */
  wants(kind: NotificationKind): boolean;
}

/** A channel that follows the daemon's settings. */
export function preferredChannel(
  sender: NotificationSender,
  preferences: () => NotificationPreferences,
): NotificationChannel {
  return {
    send: (notification) => sender.send(notification),
    wants: (kind) => {
      const chosen = preferences();
      if (!chosen.enabled) return false;
      if (kind === "test") return true;
      if (kind === "agent_message") return chosen.agentMessages;
      if (kind === "plugin_message") return chosen.pluginMessages;
      return chosen[kind];
    },
  };
}
