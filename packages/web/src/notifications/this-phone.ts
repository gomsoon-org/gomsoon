import { hasAndroidPlugin } from "../lib/phone-platform";
/** The notifications of the phone this page runs on, or null anywhere else. */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { useSyncExternalStore } from "react";
import {
  requestPhoneNotifications,
  subscribeRemoteConnectionStatus,
  subscribeRemoteHost,
} from "../api";
import {
  createPhoneNotifications,
  type PhoneHost,
  type PhoneNotifications,
  type PhonePlugin,
} from "./phone";

function start(): PhoneNotifications {
  const phone = createPhoneNotifications({
    ios: Capacitor.getPlatform() === "ios",
    plugin: registerPlugin<PhonePlugin>("Push"),
    request: requestPhoneNotifications,
    storage: window.localStorage,
    // Read by the app like the Mac's own notifications, also when it has not started yet.
    open: (target) => {
      window.location.hash =
        target.type === "chat" ? `chat=${target.chatId}` : `schedule=${target.scheduleId}`;
    },
  });
  let host: PhoneHost | null = null;
  subscribeRemoteHost((next) => {
    host = next;
    void phone.hostChanged(next).catch(() => undefined);
  });
  subscribeRemoteConnectionStatus((connected) => {
    if (!connected) phone.disconnected();
    if (connected && host) void phone.connected(host);
  });
  // The user may be back from Android's settings.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void phone.refresh();
  });
  return phone;
}

export const thisPhone: PhoneNotifications | null = (
  hasAndroidPlugin("Push") || (Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("Push"))
) ? start() : null;

export function usePhoneNotifications(phone: PhoneNotifications) {
  return useSyncExternalStore(phone.subscribe, phone.state);
}
