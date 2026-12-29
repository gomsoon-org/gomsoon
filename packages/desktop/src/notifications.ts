/** Shows the daemon's notifications through the system, and reports whether it took them. */
import type {
  NotificationDelivery,
  NotificationSender,
  NotificationTarget,
} from "@gomsoon/daemon";

const CONFIRM_MS = 5_000;
/** Kept so that a click on an older notification still opens its chat. */
const KEPT = 100;

/** What macOS says about this app's notifications. */
export type NotificationPermission = "allowed" | "denied" | "not_determined" | "unknown";

/** Why a notification the system took without complaint still cannot be called sent. */
const UNCONFIRMED: Record<Exclude<NotificationPermission, "allowed" | "denied">, string> = {
  not_determined:
    "macOS has not yet allowed Gomsoon to send notifications; this one appears only if the user allows it",
  unknown: "Could not confirm that macOS allows notifications",
};

/** The part of Electron's `Notification` that is used. */
export interface ShownNotification {
  on(event: "show" | "click" | "failed", listener: (...args: unknown[]) => void): unknown;
  show(): void;
}

export interface MacNotificationOptions {
  isSupported(): boolean;
  /** Electron reports success even for notifications the user has not allowed. */
  permission(): NotificationPermission;
  /** Whether the user wants the system's sound, asked for each notification. */
  sound(): boolean;
  create(content: { title: string; body: string; silent: boolean }): ShownNotification;
  /** Called when the user picks the notification. */
  open(target: NotificationTarget | undefined): void;
}

export async function notificationWindow<T>(
  main: T,
  isRemote: (window: T) => Promise<boolean>,
  local: () => T | Promise<T>,
): Promise<T> {
  return (await isRemote(main)) ? local() : main;
}

export function macNotificationSender(options: MacNotificationOptions): {
  send(notification: Parameters<NotificationSender["send"]>[0], opened?: () => void, review?: () => void): Promise<NotificationDelivery>;
} {
  const kept: ShownNotification[] = [];
  return {
    send({ title, body, target }, opened, review) {
      if (!options.isSupported()) {
        return Promise.resolve({
          sent: false,
          reason: "Notifications are not available on this computer",
        });
      }
      const permission = options.permission();
      if (permission === "denied") {
        return Promise.resolve({
          sent: false,
          reason: "Notifications are not allowed for Gomsoon in System Settings",
        });
      }
      const shown = options.create({ title, body, silent: !options.sound() });
      kept.push(shown);
      if (kept.length > KEPT) kept.shift();
      return new Promise<NotificationDelivery>((resolve) => {
        const timer = setTimeout(
          () => resolve({ sent: false, reason: "The system did not confirm the notification" }),
          CONFIRM_MS,
        );
        const settle = (result: NotificationDelivery) => {
          clearTimeout(timer);
          resolve(result);
        };
        shown.on("show", () =>
          settle(
            permission === "allowed"
              ? { sent: true }
              : { sent: false, reason: UNCONFIRMED[permission] },
          ),
        );
        shown.on("failed", (_event, error) =>
          settle({ sent: false, reason: `The system refused the notification: ${String(error)}` }),
        );
        shown.on("click", () => {
          opened?.();
          if (review) review();
          else options.open(target);
        });
        shown.show();
      });
    },
  };
}

/** The page fragment the web app reads to open a target. */
export function targetFragment(target: NotificationTarget): string | undefined {
  const [name, id] =
    target.type === "chat" ? ["chat", target.chatId] : ["schedule", target.scheduleId];
  return /^[A-Za-z0-9-]{1,200}$/.test(id) ? `#${name}=${id}` : undefined;
}
