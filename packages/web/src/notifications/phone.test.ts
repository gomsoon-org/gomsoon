import { describe, expect, it, vi } from "vitest";
import type { PhoneNotificationPreferences } from "@gomsoon/protocol";
import { createPhoneNotifications, type PhonePlugin } from "./phone";

const OFF: PhoneNotificationPreferences = {
  enabled: false,
  finished: false,
  failed: true,
  permission: true,
  agentMessages: true,
  pluginMessages: true,
  onlyWhenAway: true,
};
const one = { deviceId: "dev-1", hostName: "Studio" };
const two = { deviceId: "dev-2", hostName: "Laptop" };

function setup(
  options: {
    ios?: boolean;
    available?: boolean;
    permission?: "granted" | "prompt" | "denied";
    /** What Android answers when asked. */
    answer?: "granted" | "denied";
    preferences?: Partial<PhoneNotificationPreferences>;
    offered?: string;
  } = {},
) {
  const calls: string[] = [];
  const removed: string[] = [];
  const phone = {
    delivered: [] as { deliveredId: string; notificationId: string }[],
    available: options.available ?? true,
    permission: options.permission ?? "prompt",
    token: "token-1",
  };
  const listeners = new Map<string, (event: never) => void>();
  const plugin: PhonePlugin = {
    present: async ({ allow, deferred }) => void calls.push("present " + (deferred ? "silent" : allow)),
    removeDelivered: async ({ ids }) => void removed.push(...ids),
    status: async () => ({ delivered: phone.delivered, available: phone.available, permission: phone.permission }),
    requestPermission: async () => {
      calls.push("ask");
      if (phone.permission === "prompt") phone.permission = options.answer ?? "granted";
      return { available: phone.available, permission: phone.permission };
    },
    register: async ({ deviceId }) => {
      calls.push(`register ${deviceId}`);
      return { token: phone.token, key: `key-${deviceId}` };
    },
    unregister: async () => void calls.push("unregister"),
    lookAt: async ({ chatId }) => void calls.push(`look ${chatId}`),
    openSettings: async () => void calls.push("settings"),
    addListener: async (name, listener) => void listeners.set(name, listener as never),
  };
  const mac = { activeIds: ["n1", "n2"], preferences: { ...OFF, ...options.preferences }, fails: null as Error | null };
  const request = vi.fn(async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push(`${method} ${path}`);
    if (mac.fails) throw mac.fails;
    if (path === "/api/push/test") return { sent: true };
    if (method === "PUT") mac.preferences = { ...mac.preferences, enabled: true };
    if (method === "DELETE") mac.preferences = { ...mac.preferences, enabled: false };
    if (method === "PATCH") mac.preferences = { ...mac.preferences, ...(body as object) };
    if (path === "/api/push/open") {
      const { id } = body as { id: string };
      const opened = mac.activeIds.includes(id);
      mac.activeIds = mac.activeIds.filter((entry) => entry !== id);
      return { opened };
    }
    return { preferences: mac.preferences, activeIds: [...mac.activeIds] };
  });
  const stored = new Map<string, string>(
    options.offered ? [["gomsoon.pushOffered.v1", options.offered]] : [],
  );
  const opened: unknown[] = [];
  const notifications = createPhoneNotifications({
    ios: options.ios,
    plugin,
    request,
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => void stored.set(key, value),
    },
    open: (target) => opened.push(target),
  });
  const emit = (name: string, event: unknown) => listeners.get(name)!(event as never);
  return { removed, notifications, calls, phone, mac, request, stored, opened, emit };
}

describe("turning notifications on after pairing", () => {
  it("offers it once for each pairing, and not before the Mac has answered", async () => {
    const h = setup();
    expect(h.notifications.state().offer).toBeNull();
    await h.notifications.connected(one);
    expect(h.notifications.state().offer).toBe("Studio");
    h.notifications.declineOffer();
    expect(h.notifications.state().offer).toBeNull();
    await h.notifications.connected(one);
    expect(h.notifications.state().offer).toBeNull();
    await h.notifications.connected(two);
    expect(h.notifications.state().offer).toBe("Laptop");
  });

  it("offers nothing that is on already or cannot work", async () => {
    for (const options of [
      { preferences: { enabled: true }, permission: "granted" as const },
      { available: false },
      { permission: "denied" as const },
      { offered: "dev-1" },
    ]) {
      const h = setup(options);
      await h.notifications.connected(one);
      expect(h.notifications.state().offer).toBeNull();
    }
    const older = setup();
    older.mac.fails = new Error("not_found");
    await older.notifications.connected(one);
    expect(older.notifications.state()).toMatchObject({ offer: null, preferences: null });
  });

  it("does not use an answer that holds no choices", async () => {
    for (const answer of [null, {}, { preferences: { enabled: "yes" } }]) {
      const h = setup();
      h.request.mockResolvedValue(answer);
      await h.notifications.connected(one);
      expect(h.notifications.state()).toMatchObject({
        offer: null,
        preferences: null,
        error: "Update Gomsoon on the Mac to get notifications on this phone.",
      });
    }
  });

  it("asks Android, then gives the Mac this phone's address and key", async () => {
    const h = setup();
    await h.notifications.connected(one);
    h.calls.length = 0;
    await h.notifications.turnOn();
    expect(h.calls).toEqual(["ask", "register dev-1", "PUT /api/push"]);
    expect(h.request).toHaveBeenLastCalledWith("PUT", "/api/push", {
      token: "token-1",
      key: "key-dev-1",
    });
    expect(h.notifications.state()).toMatchObject({
      offer: null,
      permission: "granted",
      preferences: { enabled: true },
      error: null,
    });
  });

  it("keeps the offer open to say what went wrong", async () => {
    const h = setup();
    await h.notifications.connected(one);
    h.mac.fails = new Error("The connection was lost");
    await h.notifications.turnOn();
    expect(h.notifications.state()).toMatchObject({
      offer: "Studio",
      error: "The connection was lost",
      busy: false,
    });
    h.mac.fails = null;
    await h.notifications.turnOn();
    expect(h.notifications.state()).toMatchObject({ offer: null, error: null });
  });

  it("stays off when Android is told no, and turns on once it is allowed in its settings", async () => {
    const h = setup({ answer: "denied" });
    await h.notifications.connected(one);
    await h.notifications.turnOn();
    expect(h.calls).not.toContain("PUT /api/push");
    expect(h.notifications.state()).toMatchObject({ offer: null, permission: "denied" });
    h.phone.permission = "granted";
    await h.notifications.refresh();
    expect(h.notifications.state()).toMatchObject({
      permission: "granted",
      preferences: { enabled: true },
    });
  });

  it("does not turn on by itself for someone who never asked for it", async () => {
    const h = setup({ permission: "denied" });
    await h.notifications.connected(one);
    h.phone.permission = "granted";
    await h.notifications.refresh();
    expect(h.calls).not.toContain("PUT /api/push");
  });
});

describe("a phone with notifications on", () => {
  const on = { preferences: { enabled: true }, permission: "granted" as const };

  it("tells the Mac its address at each connection, since Google may have changed it", async () => {
    const h = setup(on);
    await h.notifications.connected(one);
    expect(h.calls).toContain("PUT /api/push");
    h.calls.length = 0;
    h.phone.token = "token-2";
    h.emit("tokenChanged", {});
    await vi.waitFor(() => expect(h.calls).toContain("PUT /api/push"));
    expect(h.request).toHaveBeenLastCalledWith("PUT", "/api/push", {
      token: "token-2",
      key: "key-dev-1",
    });
  });

  it("changes one kind, and turns off on both sides", async () => {
    const h = setup(on);
    await h.notifications.connected(one);
    await h.notifications.choose("finished", true);
    expect(h.request).toHaveBeenLastCalledWith("PATCH", "/api/push", { finished: true });
    expect(h.notifications.state().preferences?.finished).toBe(true);
    h.calls.length = 0;
    await h.notifications.turnOff();
    expect(h.calls).toEqual(["DELETE /api/push", "unregister"]);
    expect(h.notifications.state().preferences?.enabled).toBe(false);
  });

  it("says what went wrong and keeps what the Mac last said", async () => {
    const h = setup(on);
    await h.notifications.connected(one);
    h.mac.fails = new Error("Remote E2EE relay is currently offline");
    await h.notifications.choose("finished", true);
    expect(h.notifications.state()).toMatchObject({
      error: "Remote E2EE relay is currently offline",
      busy: false,
      preferences: { finished: false },
    });
  });

  it("forgets the key and what it shows when the pairing ends or changes", async () => {
    const h = setup(on);
    await h.notifications.connected(one);
    h.calls.length = 0;
    await h.notifications.hostChanged(null);
    expect(h.calls).toEqual(["unregister"]);
    expect(h.notifications.state().preferences).toBeNull();

    const other = setup(on);
    await other.notifications.connected(one);
    other.calls.length = 0;
    await other.notifications.hostChanged(two);
    expect(other.calls).toEqual(["unregister"]);
    await other.notifications.hostChanged(two);
    expect(other.calls).toEqual(["unregister"]);
  });

  it("does not register for a Mac it was unpaired from in the meantime", async () => {
    const h = setup(on);
    const connecting = h.notifications.connected(one);
    const leaving = h.notifications.hostChanged(null);
    await Promise.all([connecting, leaving]);
    expect(h.calls.at(-1)).toBe("unregister");
    expect(h.notifications.state().preferences).toBeNull();
  });

  it("opens what a tapped notification was about", () => {
    const h = setup(on);
    h.emit("open", { type: "chat", id: "chat-1" });
    h.emit("open", { type: "schedule", id: "s-1" });
    h.emit("open", { type: "other", id: "x" });
    expect(h.opened).toEqual([
      { type: "chat", chatId: "chat-1" },
      { type: "schedule", scheduleId: "s-1" },
    ]);
  });
});

it("defers a cold iPhone tap until the paired Mac answers and drops other pairings", async () => {
  const h = setup({ preferences: { enabled: true }, permission: "granted" });
  const tap = { notificationId: "n1", type: "chat", id: "chat-1", deviceId: one.deviceId };
  h.emit("open", tap);
  expect(h.opened).toEqual([]);
  await h.notifications.connected(one);
  expect(h.opened).toEqual([{ type: "chat", chatId: "chat-1" }]);
  h.emit("open", { ...tap, id: "chat-2", notificationId: "n2" });
  await vi.waitFor(() => expect(h.opened).toHaveLength(2));
  expect(h.opened).toHaveLength(2);
  await h.notifications.connected(two);
  h.emit("open", tap);
  expect(h.opened).toHaveLength(2);
  expect(h.request.mock.calls.every(([, path]) => path === "/api/push" || path === "/api/push/open")).toBe(true);
});

it("checks delayed iPhone taps against the Mac and reconciles duplicate delivered alerts", async () => {
  const h = setup({ preferences: { enabled: true }, permission: "granted" });
  h.phone.delivered = [
    { deliveredId: "first", notificationId: "live" }, { deliveredId: "copy", notificationId: "live" },
    { deliveredId: "old", notificationId: "resolved" },
  ];
  h.mac.activeIds = ["live"];
  await h.notifications.connected(one);
  expect(h.removed).toEqual(["copy", "old"]);
  const tap = { type: "schedule", id: "job", deviceId: one.deviceId };
  h.emit("open", { ...tap, notificationId: "resolved" });
  await h.notifications.refresh();
  expect(h.opened).toEqual([]);
  h.notifications.disconnected();
  h.emit("open", { ...tap, notificationId: "live" });
  expect(h.opened).toEqual([]);
  await h.notifications.connected(one);
  h.emit("open", { ...tap, notificationId: "live" });
  await h.notifications.refresh();
  expect(h.opened).toEqual([{ type: "schedule", scheduleId: "job" }]);
});

it("drops a queued change when the phone pairs again and refuses an old tap after denial", async () => {
  const h = setup({ preferences: { enabled: true }, permission: "granted" });
  await h.notifications.connected(one);
  const change = h.notifications.choose("finished", true);
  await h.notifications.connected(two);
  await change;
  expect(h.mac.preferences.finished).toBe(false);
  h.phone.permission = "denied";
  h.emit("open", { type: "chat", id: "hidden", deviceId: two.deviceId, notificationId: "live" });
  await h.notifications.refresh();
  expect(h.opened).toEqual([]);
});

it("allows only current iPhone banners and fails closed when validation goes offline", async () => {
  const h = setup({ ios: true, preferences: { enabled: true }, permission: "granted" });
  await h.notifications.connected(one);
  const notice = { deviceId: one.deviceId, notificationId: "n1", validationId: "banner" };
  h.emit("validate", notice);
  await vi.waitFor(() => expect(h.calls.at(-1)).toBe("present true"));
  h.emit("validate", { ...notice, notificationId: "resolved" });
  await vi.waitFor(() => expect(h.calls.at(-1)).toBe("present false"));
  h.mac.fails = new Error("offline");
  h.emit("validate", notice);
  await vi.waitFor(() => expect(h.calls.at(-1)).toBe("present silent"));
  h.emit("open", { type: "chat", id: "missing-pairing" });
  expect(h.opened).toEqual([]);
});

it("cannot open the old chat if pairing changes during a tap", async () => {
  const h = setup({ ios: true, preferences: { enabled: true }, permission: "granted" });
  await h.notifications.connected(one);
  let resolve!: (value: { opened: boolean }) => void;
  const reply = new Promise<{ opened: boolean }>((done) => { resolve = done; });
  h.request.mockResolvedValueOnce({ preferences: h.mac.preferences, activeIds: ["n1"] })
    .mockReturnValueOnce(reply);
  h.emit("open", { type: "chat", id: "old", deviceId: one.deviceId, notificationId: "n1" });
  await vi.waitFor(() => expect(h.request.mock.calls.at(-1)?.[1]).toBe("/api/push/open"));
  const next = h.notifications.connected(two);
  resolve({ opened: true });
  await next;
  expect(h.opened).toEqual([]);
});

it("retries the same tap after a lost claim reply, even if the alert is no longer listed", async () => {
  const h = setup({ ios: true, preferences: { enabled: true }, permission: "granted" });
  await h.notifications.connected(one);
  h.request.mockResolvedValueOnce({ preferences: h.mac.preferences, activeIds: ["n1"] })
    .mockRejectedValueOnce(new Error("lost reply"));
  h.emit("open", { type: "chat", id: "chat", deviceId: one.deviceId, notificationId: "n1" });
  await vi.waitFor(() => expect(h.notifications.state().error).toBe("lost reply"));
  h.notifications.disconnected();
  h.request.mockResolvedValueOnce({ preferences: h.mac.preferences, activeIds: [] })
    .mockResolvedValueOnce({ opened: true });
  await h.notifications.connected(one);
  expect(h.opened).toEqual([{ type: "chat", chatId: "chat" }]);
  const claims = h.request.mock.calls.filter(([, path]) => path === "/api/push/open");
  expect(claims).toHaveLength(2);
  expect(claims[0]?.[2]).toEqual(claims[1]?.[2]);
});
