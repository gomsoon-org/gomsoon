import { describe, expect, it, vi } from "vitest";
import type { NotificationPreferences } from "@gomsoon/protocol";
import { createPhoneNotifications, type PhonePlugin } from "./phone";

const OFF: NotificationPreferences = {
  enabled: false,
  finished: false,
  failed: true,
  permission: true,
  agentMessages: true,
  pluginMessages: true,
};
const one = { deviceId: "dev-1", hostName: "Studio" };
const two = { deviceId: "dev-2", hostName: "Laptop" };

function setup(
  options: {
    available?: boolean;
    permission?: "granted" | "prompt" | "denied";
    /** What Android answers when asked. */
    answer?: "granted" | "denied";
    preferences?: Partial<NotificationPreferences>;
    offered?: string;
  } = {},
) {
  const calls: string[] = [];
  const phone = {
    available: options.available ?? true,
    permission: options.permission ?? "prompt",
    token: "token-1",
  };
  const listeners = new Map<string, (event: never) => void>();
  const plugin: PhonePlugin = {
    status: async () => ({ available: phone.available, permission: phone.permission }),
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
  const mac = { preferences: { ...OFF, ...options.preferences }, fails: null as Error | null };
  const request = vi.fn(async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push(`${method} ${path}`);
    if (mac.fails) throw mac.fails;
    if (path === "/api/push/test") return { sent: true };
    if (method === "PUT") mac.preferences = { ...mac.preferences, enabled: true };
    if (method === "DELETE") mac.preferences = { ...mac.preferences, enabled: false };
    if (method === "PATCH") mac.preferences = { ...mac.preferences, ...(body as object) };
    return { preferences: mac.preferences };
  });
  const stored = new Map<string, string>(
    options.offered ? [["gomsoon.pushOffered.v1", options.offered]] : [],
  );
  const opened: unknown[] = [];
  const notifications = createPhoneNotifications({
    plugin,
    request,
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => void stored.set(key, value),
    },
    open: (target) => opened.push(target),
  });
  const emit = (name: string, event: unknown) => listeners.get(name)!(event as never);
  return { notifications, calls, phone, mac, request, stored, opened, emit };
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
  const tap = { type: "chat", id: "chat-1", deviceId: one.deviceId };
  h.emit("open", tap);
  expect(h.opened).toEqual([]);
  await h.notifications.connected(one);
  expect(h.opened).toEqual([{ type: "chat", chatId: "chat-1" }]);
  h.emit("open", { ...tap, id: "chat-2" });
  expect(h.opened).toHaveLength(2);
  await h.notifications.connected(two);
  h.emit("open", tap);
  expect(h.opened).toHaveLength(2);
  expect(h.request.mock.calls.every(([, path]) => path === "/api/push")).toBe(true);
});
