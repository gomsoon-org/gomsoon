/**
 * Notifications on this phone while the app is closed. The paired Mac keeps what this phone chose;
 * The OS and push service decide whether anything can arrive. The key that notifications are encrypted
 * with is made and kept by the native side.
 */
import {
  NotificationPreferencesSchema,
  type NotificationDelivery,
  type NotificationPreferences,
  type NotificationTarget,
  type PushPreferencesPatch,
} from "@gomsoon/protocol";

export type PhonePermission = "granted" | "prompt" | "denied";

interface PhoneStatus {
  /** False without Google's services, which wake the phone. */
  available: boolean;
  permission: PhonePermission;
}

/** `PushPlugin.java`. */
export interface PhonePlugin {
  status(): Promise<PhoneStatus>;
  requestPermission(): Promise<PhoneStatus>;
  register(options: { deviceId: string }): Promise<{ token: string; key: string }>;
  unregister(): Promise<void>;
  lookAt(options: { chatId: string | null }): Promise<void>;
  openSettings(): Promise<void>;
  addListener(name: "tokenChanged", listener: () => void): Promise<unknown>;
  addListener(
    name: "open",
    listener: (event: { type: string; id: string; deviceId?: string }) => void,
  ): Promise<unknown>;
}

export interface PhoneHost {
  deviceId: string;
  hostName: string;
}

export interface PhoneNotificationState extends PhoneStatus {
  /** What the Mac has for this phone; null until it has answered. */
  preferences: NotificationPreferences | null;
  /** The Mac's name while the user is to be asked whether to turn notifications on. */
  offer: string | null;
  busy: boolean;
  error: string | null;
}

export interface PhoneNotificationOptions {
  plugin: PhonePlugin;
  /** Calls the paired Mac. */
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  storage: Pick<Storage, "getItem" | "setItem">;
  open(target: NotificationTarget): void;
}

const OFFERED_KEY = "gomsoon.pushOffered.v1";

const FAILURES: Record<string, string> = {
  "no-token": "Google did not answer. Check the phone's connection and try again.",
  not_found: "Update Gomsoon on the Mac to get notifications on this phone.",
  unavailable: "Notifications need Google Play services, which this phone does not have.",
};

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return FAILURES[text] ?? text;
}

export function createPhoneNotifications(options: PhoneNotificationOptions) {
  const { plugin, request, storage } = options;
  let state: PhoneNotificationState = {
    available: true,
    permission: "prompt",
    preferences: null,
    offer: null,
    busy: false,
    error: null,
  };
  let host: PhoneHost | null | undefined;
  /** The user turned notifications on, and the OS still says no. */
  let wanted = false;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const set = (change: Partial<PhoneNotificationState>) => {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  };

  /** One change at a time, so that turning off never overtakes turning on. */
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  const call = async (method: string, body?: unknown): Promise<void> => {
    const answer = (await request(method, "/api/push", body)) as { preferences?: unknown } | null;
    const parsed = NotificationPreferencesSchema.safeParse(answer?.preferences);
    if (!parsed.success) throw new Error("not_found");
    set({ preferences: parsed.data });
  };

  const register = async (to: PhoneHost): Promise<void> => {
    const registration = await plugin.register({ deviceId: to.deviceId });
    if (host?.deviceId === to.deviceId) await call("PUT", registration);
  };

  const wasOffered = (to: PhoneHost) => storage.getItem(OFFERED_KEY) === to.deviceId;

  const closeOffer = () => {
    if (host) storage.setItem(OFFERED_KEY, host.deviceId);
    set({ offer: null });
  };

  /** Something the user did, whose failure they are told about. */
  const act = (work: (to: PhoneHost) => Promise<void>): Promise<void> =>
    enqueue(async () => {
      const to = host;
      if (!to) return;
      set({ busy: true, error: null });
      try {
        await work(to);
      } catch (error) {
        set({ error: describe(error) });
      } finally {
        set({ busy: false });
      }
    });

  let pending: { deviceId: string; target: NotificationTarget } | undefined;
  let ready: string | undefined;
  const flush = () => {
    if (!pending || ready !== pending.deviceId || host?.deviceId !== ready) return;
    const { target } = pending;
    pending = undefined;
    if (state.permission === "granted" && state.preferences?.enabled) options.open(target);
  };

  const refresh = (): Promise<void> =>
    enqueue(async () => {
      const to = host;
      if (!to) return;
      try {
        set(await plugin.status());
        await call("GET");
        const { available, permission, preferences } = state;
        if (!available || !preferences || host?.deviceId !== to.deviceId) return;
        ready = to.deviceId;
        flush();
        if (permission === "granted" && (preferences.enabled || wanted)) {
          wanted = false;
          await register(to);
        }
        const askable = permission !== "denied" && !state.preferences?.enabled;
        set({ offer: askable && !wasOffered(to) ? to.hostName : null, error: null });
      } catch (error) {
        // Offline, or a Mac app from before phones could be notified.
        set({ error: describe(error) });
      }
    });

  const hostChanged = (next: PhoneHost | null): Promise<void> => {
    const first = host === undefined;
    if (!first && host?.deviceId === next?.deviceId) return queue.then(() => undefined);
    ready = undefined;
    if (!first || pending?.deviceId !== next?.deviceId) pending = undefined;
    host = next;
    wanted = false;
    set({ preferences: null, offer: null, error: null });
    // At the start, a host is the one from last time, whose key this phone still holds.
    if (first && next) return Promise.resolve();
    return enqueue(async () => {
      await plugin.unregister();
      set({ preferences: null, offer: null });
    });
  };

  void plugin.addListener("tokenChanged", () => {
    if (state.preferences?.enabled) void refresh();
  });
  void plugin.addListener("open", ({ type, id, deviceId }) => {
    if (deviceId !== undefined) {
      if (!deviceId || (host !== undefined && deviceId !== host?.deviceId)) return;
      if (type !== "chat" && type !== "schedule") return;
      pending = { deviceId, target: type === "chat" ? { type, chatId: id } : { type, scheduleId: id } };
      flush();
      return;
    }
    if (type === "chat") options.open({ type, chatId: id });
    else if (type === "schedule") options.open({ type, scheduleId: id });
  });

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    hostChanged,
    /** The Mac can be reached, for the first time or again. */
    async connected(to: PhoneHost): Promise<void> {
      void hostChanged(to);
      await refresh();
    },
    disconnected: () => { ready = undefined; },
    refresh,
    turnOn: () =>
      act(async (to) => {
        const status = await plugin.requestPermission();
        set(status);
        wanted = status.permission !== "granted";
        // A failure leaves the offer open, which then says what went wrong.
        if (!wanted) await register(to);
        closeOffer();
      }),
    turnOff: () =>
      act(async () => {
        wanted = false;
        await call("DELETE");
        await plugin.unregister();
      }),
    choose: (key: keyof PushPreferencesPatch, on: boolean) =>
      act(() => call("PATCH", { [key]: on })),
    async sendTest(): Promise<NotificationDelivery> {
      return (await request("POST", "/api/push/test")) as NotificationDelivery;
    },
    declineOffer: closeOffer,
    openSettings: () => plugin.openSettings().catch(() => undefined),
    lookAt: (chatId: string | null) => void plugin.lookAt({ chatId }).catch(() => undefined),
  };
}

export type PhoneNotifications = ReturnType<typeof createPhoneNotifications>;
