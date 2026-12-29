import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectDesktopBridge,
  createDesktopBridgeHost,
  desktopSocketPath,
  readRuntimeInfo,
  removeRuntimeInfo,
  startDesktopBridge,
  writeRuntimeInfo,
  type DaemonRuntimeInfo,
} from "./desktop-bridge.js";
import { TeamError } from "./team/journal.js";
import type { Shared } from "./shared-projects/wiring.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gomsoon-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runtime info persistence", () => {
  it("writes with 0600 permissions, reads back, and only removes when pid matches", async () => {
    const dir = makeTempDir();
    const info: DaemonRuntimeInfo = {
      pid: 12345,
      host: "127.0.0.1",
      port: 7420,
      appVersion: "0.1.42",
      managedByDesktop: true,
      teamUnlocked: false,
      desktopSocket: desktopSocketPath(dir),
      startedAt: "2026-12-28T00:00:00.000Z",
    };

    await writeRuntimeInfo(dir, info);
    expect(await readRuntimeInfo(dir)).toEqual(info);
    expect(statSync(join(dir, "daemon.json")).mode & 0o777).toBe(0o600);

    // A different pid must not erase a newer daemon's runtime info.
    await removeRuntimeInfo(dir, 99999);
    expect(await readRuntimeInfo(dir)).toEqual(info);

    await removeRuntimeInfo(dir, 12345);
    expect(await readRuntimeInfo(dir)).toBeNull();
  });
});

describe("desktop-daemon Unix socket bridge", () => {
  async function start(shared?: Shared) {
    const dir = makeTempDir();
    const sock = desktopSocketPath(dir);
    const info: DaemonRuntimeInfo = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 7421,
      appVersion: "0.1.42",
      managedByDesktop: true,
      desktopSocket: sock,
      startedAt: "2026-12-28T00:00:00.000Z",
    };

    const reconnectRelayNow = vi.fn();
    const userLeftMac = vi.fn();
    const onShutdown = vi.fn();
    const host = createDesktopBridgeHost();
    const destinationListeners = new Set<(share: string, message: unknown) => void>();
    const server = await startDesktopBridge({
      socketPath: sock,
      info,
      host,
      shared,
      daemon: {
        reconnectRelayNow,
        userLeftMac,
        team: {
          serve: vi.fn((_actor, channel) => {
            channel.onFrame((data: Uint8Array) => channel.send(data));
            return () => {};
          }),
          connectOwner: vi.fn(async (_share, listener) => ({
            send: async (msg: unknown) => {
              listener({ type: "typing", echo: msg } as never);
            },
            close: vi.fn(),
          })),
          owner: {
            shares: () => [{ share: "s1", project: "/tmp/p", ended: false, policy: 1 }],
            claims: async () => [],
            held: async () => [],
            discard: async () => {},
            destinations: async () => ({ policy: 1, allowed: ["example.com"] }),
            cancelStart: () => true,
            request: async (msg: unknown) => {
              if ((msg as { fail?: boolean })?.fail) throw new TeamError("not_allowed");
              return [];
            },
            file: async () => ({
              size: 6,
              revision: 1,
              async *chunks() {
                yield Buffer.from([1, 2]);
                yield Buffer.from([0, 255, 10, 128]);
              },
            }),
            onDestination: (fn) => {
              destinationListeners.add(fn as (share: string, message: unknown) => void);
              return () => void destinationListeners.delete(fn as (share: string, message: unknown) => void);
            },
          },
        },
      },
      onShutdown,
    });
    return { sock, server, info, host, onShutdown, reconnectRelayNow, userLeftMac, destinationListeners };
  }

  it("passes shared calls and desktop-chosen paths separately, and fans out events to the active desktop", async () => {
    const shared: Shared = {
      handle: vi.fn(async () => ({ ok: true as const, value: { saved: true } })),
      wake: vi.fn(),
      openLink: vi.fn(),
      close: vi.fn(),
    };
    const { sock, host, server } = await start(shared);
    try {
      const client = await connectDesktopBridge(sock, {});
      const updates = vi.fn();
      const notices = vi.fn();
      const offUpdate = client.shared.onUpdate(updates);
      const offNotify = client.shared.onNotify(notices);
      const other = vi.fn();
      client.shared.onUpdate(other);
      const update = { type: "invitation" as const, link: "test" };
      client.shared.wake();
      client.shared.openLink("gomsoon://team/test");
      host.sharedUpdate(update);
      host.sharedNotify("Join request", "Someone is waiting", { share: "s1", device: "d1", invite: "i1" });
      const message = { op: "save", body: { path: "a.bin" }, savePath: "ignored" };
      expect(await client.shared.handle(message, "/tmp/chosen-📁.bin")).toEqual({ ok: true, value: { saved: true } });
      expect(shared.handle).toHaveBeenCalledWith(message, "/tmp/chosen-📁.bin");
      expect(shared.wake).toHaveBeenCalledOnce();
      expect(shared.openLink).toHaveBeenCalledWith("gomsoon://team/test");
      expect(updates).toHaveBeenCalledWith(update);
      expect(other).toHaveBeenCalledWith(update);
      expect(notices).toHaveBeenCalledWith("Join request", "Someone is waiting", { share: "s1", device: "d1", invite: "i1" });

      offUpdate();
      offNotify();
      host.sharedUpdate(update);
      host.sharedNotify("Ignored", "Ignored");
      vi.mocked(shared.handle).mockResolvedValueOnce({ ok: false, code: "invalid" });
      expect(await client.shared.handle(message)).toEqual({ ok: false, code: "invalid" });
      expect(shared.handle).toHaveBeenLastCalledWith(message, undefined);
      expect(updates).toHaveBeenCalledOnce();
      expect(notices).toHaveBeenCalledOnce();
      expect(other).toHaveBeenCalledTimes(2);

      const next = await connectDesktopBridge(sock, {});
      const nextUpdate = vi.fn();
      next.shared.onUpdate(nextUpdate);
      host.sharedUpdate(update);
      await next.setUserActive(true);
      expect(nextUpdate).toHaveBeenCalledWith(update);
      expect(other).toHaveBeenCalledTimes(2);
      expect(shared.close).not.toHaveBeenCalled();
      next.disconnect();
    } finally {
      await server.close();
    }
  });

  it("proxies power events, notifications, userIsHere, loginItem, shutdown, and falls back after disconnect", async () => {
    const { sock, server, info, host, onShutdown, reconnectRelayNow, userLeftMac, destinationListeners } = await start();

    try {
      expect(statSync(sock).mode & 0o777).toBe(0o600);
      // Before any desktop connects: notifications do not send, userIsHere is false, loginItem is unsupported.
      expect(host.userIsHere()).toBe(false);
      expect(await host.notificationSender.send({ id: "1", kind: "agent_message", title: "Hi", body: "Body" })).toEqual({
        sent: false,
        reason: "desktop_disconnected",
      });
      expect(await host.loginItem.read()).toBeUndefined();

      const sentNotifications: unknown[] = [];
      let click: (() => void) | undefined;
      const opened = vi.fn();
      let loginItemState = { openAtLogin: false, needsApproval: false };
      const client = await connectDesktopBridge(sock, {
        sendNotification: async (n, onClick) => {
          click = onClick;
          sentNotifications.push(n);
          return { sent: true };
        },
        readLoginItem: () => loginItemState,
        writeLoginItem: (openAtLogin) => {
          loginItemState = { openAtLogin, needsApproval: false };
          return loginItemState;
        },
      });

      expect(client.info).toEqual(info);
      expect(await client.shared.handle({ op: "status" })).toEqual({ ok: false, code: "unsupported" });

      // Power & idle sync
      await client.setUserActive(true);
      expect(host.userIsHere()).toBe(true);
      await client.reconnectRelayNow();
      await client.userLeftMac();
      expect(reconnectRelayNow).toHaveBeenCalledOnce();
      expect(userLeftMac).toHaveBeenCalledOnce();

      // Notification forwarding
      expect(
        await host.notificationSender.send({ id: "2", kind: "agent_message", title: "Done", body: "All set" }, opened),
      ).toEqual({ sent: true });
      expect(sentNotifications).toHaveLength(1);
      expect(opened).not.toHaveBeenCalled();
      expect(click).toBeDefined();
      click?.();
      click?.();
      await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());

      // Login item forwarding
      expect(await host.loginItem.read()).toEqual({ openAtLogin: false, needsApproval: false });
      expect(await host.loginItem.write(true)).toEqual({ openAtLogin: true, needsApproval: false });
      expect(loginItemState.openAtLogin).toBe(true);

      // Team owner + file streaming + TeamError preservation
      expect(await client.team.owner.shares()).toEqual([{ share: "s1", project: "/tmp/p", ended: false, policy: 1 }]);
      await expect(client.team.owner.request({ fail: true })).rejects.toMatchObject({ code: "not_allowed" });
      const dl = await client.team.owner.file("s1", "download", {});
      const parts: Uint8Array[] = [];
      for await (const chunk of dl.chunks()) parts.push(chunk);
      expect(Buffer.concat(parts)).toEqual(Buffer.from([1, 2, 0, 255, 10, 128]));

      // Destination event push
      const destEvents: unknown[] = [];
      client.team.owner.onDestination((share, msg) => destEvents.push({ share, msg }));
      for (const fn of destinationListeners) fn("s1", { type: "origin", body: { origin: "https://a.test" } });
      await vi.waitFor(() => expect(destEvents).toHaveLength(1));

      // Disconnect without shutting down daemon
      client.disconnect();
      await vi.waitFor(() => expect(host.userIsHere()).toBe(false));
      expect(onShutdown).not.toHaveBeenCalled();
      expect(await host.notificationSender.send({ id: "3", kind: "agent_message", title: "After", body: "Gone" })).toEqual({
        sent: false,
        reason: "desktop_disconnected",
      });

      // Reconnect and request shutdown
      const client2 = await connectDesktopBridge(sock, {});
      await client2.shutdown();
      expect(onShutdown).toHaveBeenCalledOnce();
      client2.disconnect();
    } finally {
      await server.close();
    }
  });
});
