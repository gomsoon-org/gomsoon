/**
 * Notifications on this phone while the app is closed. The paired Mac keeps what this phone chose;
 * The OS and push service decide whether anything can arrive. The key that notifications are encrypted
 * with is made and kept by the native side.
 */
import {
  PhoneNotificationPreferencesSchema,
  type NotificationDelivery,
  type NotificationTarget,
  type PhoneNotificationPreferences,
  type PushPreferencesPatch,
} from "@gomsoon/protocol";

export type PhonePermission = "granted" | "prompt" | "denied";

interface PhoneStatus {
  /** Snapshot taken before asking the Mac, so newer deliveries cannot be removed. */
  delivered?: { deliveredId: string; notificationId: string }[];
  /** False without Google's services, which wake the phone. */
  available: boolean;
  permission: PhonePermission;
}

/** Native Push bridge. Only iOS asks the Mac to validate foreground banners. */
export interface PhonePlugin {
  status(): Promise<PhoneStatus>;
  requestPermission(): Promise<PhoneStatus>;
  register(options: { deviceId: string }): Promise<{ token: string; key: string }>;
  unregister(): Promise<void>;
  lookAt(options: { chatId: string | null }): Promise<void>;
  openSettings(): Promise<void>;
  removeDelivered(options: { ids: string[] }): Promise<void>;
  present(options: { validationId: string; allow: boolean; deferred: boolean }): Promise<void>;
  addListener(
    name: "validate",
    listener: (event: { validationId: string; deviceId: string; notificationId: string }) => void,
  ): Promise<unknown>;
  addListener(name: "tokenChanged", listener: () => void): Promise<unknown>;
  addListener(
    name: "open",
    listener: (event: { type: string; id: string; deviceId?: string; notificationId?: string }) => void,
  ): Promise<unknown>;
}

export interface PhoneHost {
  deviceId: string;
  hostName: string;
}

export interface PhoneNotificationState extends PhoneStatus {
  /** What the Mac has for this phone; null until it has answered. */
  preferences: PhoneNotificationPreferences | null;
  /** The Mac's name while the user is to be asked whether to turn notifications on. */
  offer: string | null;
  busy: boolean;
  error: string | null;
}

export interface PhoneNotificationOptions {
  plugin: PhonePlugin;
  ios?: boolean;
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

  const call = async (method: string, body?: unknown) => {
    const to = host;
    const start = epoch;
    const answer = (await request(method, "/api/push", body)) as {
      preferences?: unknown;
      activeIds?: string[];
    } | null;
    if (host !== to || start !== epoch) return;
    const parsed = PhoneNotificationPreferencesSchema.safeParse(answer?.preferences);
    if (!parsed.success) throw new Error("not_found");
    set({ preferences: parsed.data });
    return answer?.activeIds;
  };

  const register = async (to: PhoneHost): Promise<void> => {
    const registration = await plugin.register({ deviceId: to.deviceId });
    if (host === to) await call("PUT", registration);
  };

  const wasOffered = (to: PhoneHost) => storage.getItem(OFFERED_KEY) === to.deviceId;

  const closeOffer = () => {
    if (host) storage.setItem(OFFERED_KEY, host.deviceId);
    set({ offer: null });
  };

  /** Something the user did, whose failure they are told about. */
  const act = (work: (to: PhoneHost) => Promise<void>): Promise<void> => {
    const to = host;
    return enqueue(async () => {
      if (!to || host !== to) return;
      set({ busy: true, error: null });
      try {
        await work(to);
      } catch (error) {
        if (host === to) set({ error: describe(error) });
      } finally {
        set({ busy: false });
      }
    });
  };

  let pending: {
    deviceId: string;
    notificationId: string;
    target: NotificationTarget;
    tapId?: string;
  } | undefined;
  let connected = false;
  let epoch = 0;

  const sync = async (renew: boolean) => {
    const to = host;
    const start = epoch;
    const current = () => host === to && epoch === start;
    if (!to) return;
    try {
      const { delivered, ...status } = await plugin.status();
      if (!current()) return;
      set(status);
      const tap = pending;
      const active = await call("GET");
      if (!current()) return;
      const { available, permission, preferences } = state;
      if (!available || !preferences) return;
      const allowed = permission === "granted" && preferences.enabled;
      const live = new Set(allowed ? active : []);
      if (tap && tap === pending && connected) {
        // A lost reply can leave the ID absent even though this tap succeeded.
        if (allowed && (live.delete(tap.notificationId) || tap.tapId)) {
          tap.tapId ??= crypto.randomUUID();
          const result = await request("POST", "/api/push/open", {
            id: tap.notificationId, tapId: tap.tapId,
          }) as { opened: boolean };
          if (!current()) return;
          if (result.opened === true) options.open(tap.target);
        }
        if (pending === tap) pending = undefined;
      }
      if (delivered && (active || !allowed)) {
        const ids = delivered.filter(({ notificationId }) => !live.delete(notificationId)).map(({ deliveredId }) => deliveredId);
        if (ids.length) await plugin.removeDelivered({ ids });
      }
      if (!renew || !current()) return;
      if (permission === "granted" && (preferences.enabled || wanted)) {
        await register(to);
        if (!current()) return;
        wanted = false;
      }
      const askable = permission !== "denied" && !state.preferences?.enabled;
      set({ offer: askable && !wasOffered(to) ? to.hostName : null, error: null });
    } catch (error) {
      if (current()) set({ error: describe(error) });
    }
  };

  const refresh = () => enqueue(() => sync(true));

  const hostChanged = (next: PhoneHost | null): Promise<void> => {
    const first = host === undefined;
    if (!first && host?.deviceId === next?.deviceId) return queue.then(() => undefined);
    connected = false;
    epoch++;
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
  if (options.ios) {
    void plugin.addListener("validate", async ({ validationId, deviceId, notificationId }) => {
      const start = epoch;
      let allow = false;
      let deferred = deviceId === host?.deviceId;
      try {
        if (connected && deviceId === host?.deviceId) {
          const answer = await request("GET", "/api/push") as { activeIds?: string[] };
          deferred = start !== epoch;
          allow = !deferred && answer.activeIds?.includes(notificationId) === true;
        }
      } catch {
        // An offline Mac cannot confirm a foreground banner.
        allow = false;
      }
      await plugin.present({ validationId, allow, deferred });
    });
  }
  void plugin.addListener("open", ({ type, id, deviceId, notificationId }) => {
    if (type !== "chat" && type !== "schedule") return;
    const target = type === "chat" ? { type, chatId: id } as const : { type, scheduleId: id } as const;
    if (!options.ios && deviceId === undefined) {
      options.open(target);
      return;
    }
    if (!notificationId || !deviceId || (host !== undefined && deviceId !== host?.deviceId)) return;
    if (pending?.notificationId === notificationId && pending.deviceId === deviceId) return;
    pending = { deviceId, notificationId, target };
    if (connected) void enqueue(() => sync(false));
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
      connected = true;
      await refresh();
    },
    disconnected: () => { connected = false; epoch++; },
    refresh,
    turnOn: () =>
      act(async (to) => {
        const status = await plugin.requestPermission();
        if (host !== to) return;
        set({ available: status.available, permission: status.permission });
        wanted = status.permission !== "granted";
        // A failure leaves the offer open, which then says what went wrong.
        if (!wanted) await register(to);
        if (host === to) closeOffer();
      }),
    turnOff: () =>
      act(async () => {
        wanted = false;
        await call("DELETE");
        await plugin.unregister();
      }),
    choose: (key: keyof PushPreferencesPatch, on: boolean) =>
      act(async () => { await call("PATCH", { [key]: on }); }),
    async sendTest(): Promise<NotificationDelivery> {
      return (await request("POST", "/api/push/test")) as NotificationDelivery;
    },
    declineOffer: closeOffer,
    openSettings: () => plugin.openSettings().catch(() => undefined),
    lookAt: (chatId: string | null) => void plugin.lookAt({ chatId }).catch(() => undefined),
  };
}

export type PhoneNotifications = ReturnType<typeof createPhoneNotifications>;
