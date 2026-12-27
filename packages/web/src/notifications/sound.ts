/**
 * Whether the Mac app's notifications make a sound. The app keeps the choice; every part of the page
 * that shows it reads the same copy.
 */
import { useSyncExternalStore } from "react";

export interface NotificationSoundBridge {
  get(): Promise<unknown>;
  set(enabled: boolean): Promise<unknown>;
}

export function notificationSoundStore(bridge: NotificationSoundBridge | undefined) {
  let shown = true;
  let saved = true;
  let changes = 0;
  let asked = false;
  const listeners = new Set<() => void>();

  const show = (next: boolean) => {
    if (next === shown) return;
    shown = next;
    for (const listener of listeners) listener();
  };

  return {
    available: bridge !== undefined,
    enabled: () => shown,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (bridge && !asked) {
        asked = true;
        bridge.get().then(
          (value) => {
            if (typeof value !== "boolean") return;
            saved = value;
            if (changes === 0) show(value);
          },
          () => {
            asked = false;
          },
        );
      }
      return () => void listeners.delete(listener);
    },
    setEnabled(enabled: boolean): void {
      if (!bridge) return;
      const change = ++changes;
      show(enabled);
      bridge.set(enabled).then(
        () => {
          saved = enabled;
        },
        () => {
          if (change === changes) show(saved);
        },
      );
    },
  };
}

let shared: ReturnType<typeof notificationSoundStore> | undefined;

/** Made at first use: the desktop app's bridge is there before the page's scripts run. */
const store = () =>
  (shared ??= notificationSoundStore(
    (globalThis as { gomsoonDesktop?: { notificationSound?: NotificationSoundBridge } }).gomsoonDesktop
      ?.notificationSound,
  ));

export function useNotificationSound(): {
  enabled: boolean;
  setEnabled: (value: boolean) => void;
  /** Only in the Mac app, which is what shows the notifications. */
  available: boolean;
} {
  const { subscribe, enabled, setEnabled, available } = store();
  const value = useSyncExternalStore(subscribe, enabled, enabled);
  return { enabled: value, setEnabled, available };
}
