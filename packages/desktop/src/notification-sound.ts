/** Whether this app's notifications make the system's sound, kept in the app's own data folder. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { IpcMainInvokeEvent, WebContents } from "electron";

export interface NotificationSound {
  enabled(): boolean;
  /** Throws when it cannot be saved, and then nothing changes. */
  setEnabled(enabled: boolean): void;
}

export function notificationSound(file: string): NotificationSound {
  let enabled = stored(file);
  return {
    enabled: () => enabled,
    setEnabled(next) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ enabled: next }));
      enabled = next;
    },
  };
}

/** On unless it was turned off: notifications made a sound before there was a choice. */
function stored(file: string): boolean {
  try {
    const content = JSON.parse(readFileSync(file, "utf8")) as { enabled?: unknown } | null;
    return content?.enabled !== false;
  } catch {
    return true;
  }
}

/** Lets the app's own page, in its main frame alone, read and change the preference. */
export function serveNotificationSound(
  contents: Pick<WebContents, "ipc" | "mainFrame">,
  appOrigin: string,
  sound: NotificationSound,
): void {
  const check = ({ senderFrame }: IpcMainInvokeEvent) => {
    if (!senderFrame || senderFrame !== contents.mainFrame || new URL(senderFrame.url).origin !== appOrigin) {
      throw new Error("Not the app's page");
    }
  };
  contents.ipc.handle("gomsoon:notification-sound", (event) => {
    check(event);
    return sound.enabled();
  });
  contents.ipc.handle("gomsoon:set-notification-sound", (event, enabled: unknown) => {
    check(event);
    if (typeof enabled !== "boolean") throw new Error("Expected on or off");
    sound.setEnabled(enabled);
  });
}
