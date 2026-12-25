/** What is sent to the user, and how it reaches them on this Mac. Phones are in `phones.ts`. */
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
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  /** Absent for a test, which only brings the app forward. */
  target?: NotificationTarget;
  /** The permission request it is about. */
  requestId?: string;
}

export interface NotificationSender {
  /**
   * Resolves `sent` only once the system has taken the notification. `opened` is called when the
   * user picks it.
   */
  send(notification: Notification, opened?: () => void): Promise<NotificationDelivery>;
}

export interface NotificationChannel extends NotificationSender {
  /** Whether the user wants this kind through this channel. */
  wants(kind: NotificationKind): boolean;
}

/** Whether these choices let a kind through. */
export function wantsKind(chosen: NotificationPreferences, kind: NotificationKind): boolean {
  if (!chosen.enabled) return false;
  if (kind === "test") return true;
  if (kind === "agent_message") return chosen.agentMessages;
  if (kind === "plugin_message") return chosen.pluginMessages;
  return chosen[kind];
}

/** A channel that follows the daemon's settings. */
export function preferredChannel(
  sender: NotificationSender,
  preferences: () => NotificationPreferences,
): NotificationChannel {
  return {
    send: (notification, opened) => sender.send(notification, opened),
    wants: (kind) => wantsKind(preferences(), kind),
  };
}
