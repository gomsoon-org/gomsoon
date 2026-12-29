// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { type StoredRemoteHost, REMOTE_HOST_STORAGE_KEY } from "./remote-client";

const at = "2026-12-29T00:00:00.000Z";
const host = (id: string): StoredRemoteHost => ({
  hostName: "Home",
  keyFingerprint: "sha256:" + id.repeat(64),
  deviceId: "dev_" + id,
  deviceToken: "test-" + id,
  relayUrl: "wss://relay.example.org/relay",
  routeId: "rt-" + id.repeat(52),
  daemonPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  deviceName: "Mac",
});
const permission = {
  id: "req",
  sessionId: "same",
  turnId: "t",
  toolName: "edit",
  summary: "Edit",
  createdAt: at,
};
const chat = {
  sessionId: "same",
  workspaceId: "w",
  title: "Work",
  cwd: "/repo",
  provider: "claude",
  updatedAt: at,
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
});

it("preserves a legacy pairing and separates two Macs with identical chat IDs", async () => {
  vi.stubGlobal("gomsoonDesktop", {});
  const { computers, saveComputer, forgetComputer, preferredComputer, setPreferredComputer, readAttention } =
    await import("./mac-hosts");
  const { watchAttention } = await import("./mac-monitor");
  const first = host("a"),
    second = host("b");
  localStorage.setItem(REMOTE_HOST_STORAGE_KEY, JSON.stringify(first));
  saveComputer(second);
  saveComputer(second);
  expect(computers()).toHaveLength(2);
  const a = watchAttention(first.keyFingerprint),
    b = watchAttention(second.keyFingerprint);
  a.onDaemonMessage({ type: "hello", chatSessions: [{ ...chat, pendingPermissions: [permission] }] });
  b.onDaemonMessage({ type: "hello", chatSessions: [chat] });
  expect(readAttention(first.keyFingerprint)?.pending).toEqual([["req", "same"]]);
  expect(readAttention(second.keyFingerprint)?.pending).toEqual([]);
  setPreferredComputer(second.keyFingerprint);
  forgetComputer(second.keyFingerprint);
  expect(computers()).toEqual([first]);
  expect(preferredComputer()).toBeNull();
  expect(readAttention(second.keyFingerprint)).toBeNull();
});

it("does not resurrect a resolved permission from a late page or report duplicates", async () => {
  const { watchAttention } = await import("./mac-monitor");
  const { readAttention } = await import("./mac-hosts");
  const { RemoteRelayClient } = await import("./remote-client");
  const client = new RemoteRelayClient({ storage: null });
  let reply!: (r: unknown) => void;
  vi.spyOn(client, "requestJson").mockImplementation(
    () =>
      new Promise((r) => {
        reply = r;
      })
  );
  const monitor = watchAttention("test", client);
  monitor.onDaemonMessage({ type: "hello", chatSessions: [], nextSessions: { chats: 1, imported: 1 } });
  monitor.onDaemonMessage({ type: "chat_permission_requested", permission });
  monitor.onDaemonMessage({ type: "chat_permission_requested", permission });
  expect(readAttention("test")?.pending).toHaveLength(1);
  monitor.onDaemonMessage({
    type: "chat_permission_resolved",
    sessionId: "same",
    permissionId: "req",
    decision: "allow_once",
  });
  reply({ chatSessions: [{ ...chat, pendingPermissions: [permission] }] });
  await new Promise((r) => setTimeout(r, 5));
  expect(readAttention("test")?.pending).toEqual([]);
});

it("rejects a paused default before changing either the pairing or pending navigation", async () => {
  vi.stubGlobal("gomsoonDesktop", {});
  const { saveComputer, openComputer, setPaused } = await import("./mac-hosts");
  const home = host("a");
  saveComputer(home);
  setPaused(home.keyFingerprint, true);
  openComputer(home.keyFingerprint, { folder: true });
  expect(localStorage.getItem(REMOTE_HOST_STORAGE_KEY)).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it("never reconnects the command channel to retry a failed background page", async () => {
  vi.useFakeTimers();
  try {
    const { watchAttention } = await import("./mac-monitor");
    const { RemoteRelayClient } = await import("./remote-client");
    const client = new RemoteRelayClient({ storage: null });
    vi.spyOn(client, "isConnected").mockReturnValue(true);
    const reconnect = vi.spyOn(client, "reconnect").mockResolvedValue();
    const read = vi
      .spyOn(client, "requestJson")
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue({ chatSessions: [] });
    watchAttention("a", client).onDaemonMessage({
      type: "hello",
      chatSessions: [chat],
      nextSessions: { chats: 1, imported: 0 },
    });
    await vi.advanceTimersByTimeAsync(5500);
    expect(reconnect).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps offline drafts separate even when both hosts assign the same device and chat IDs", async () => {
  const { macStorage } = await import("./mac-hosts");
  const { savePromptDrafts, loadPromptDrafts } = await import("./lib/prompt-drafts");
  const a = macStorage(host("a").keyFingerprint),
    b = macStorage(host("b").keyFingerprint);
  savePromptDrafts("same", { chat: "draft A" }, a);
  expect(loadPromptDrafts("same", b)).toEqual({});
  savePromptDrafts("same", { chat: "draft B" }, b);
  expect(loadPromptDrafts("same", macStorage(host("a").keyFingerprint))).toEqual({ chat: "draft A" });
});

it("recovers offline text after the same Mac issues a new device ID", async () => {
  const { macStorage } = await import("./mac-hosts");
  const { savePromptDrafts, loadPromptDrafts } = await import("./lib/prompt-drafts");
  const key = host("a").keyFingerprint;
  savePromptDrafts("old-device", { chat: "unsent" }, macStorage(key));
  expect(loadPromptDrafts("new-device", macStorage(key))).toEqual({ chat: "unsent" });
});
