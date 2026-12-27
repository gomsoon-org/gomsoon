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
  it("proxies power events, notifications, userIsHere, loginItem, shutdown, and falls back after disconnect", async () => {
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
              size: 5,
              revision: 1,
              async *chunks() {
                yield Buffer.from("he");
                yield Buffer.from("llo");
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
      let loginItemState = { openAtLogin: false, needsApproval: false };
      const client = await connectDesktopBridge(sock, {
        sendNotification: async (n) => {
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

      // Power & idle sync
      await client.setUserActive(true);
      expect(host.userIsHere()).toBe(true);
      await client.reconnectRelayNow();
      await client.userLeftMac();
      expect(reconnectRelayNow).toHaveBeenCalledOnce();
      expect(userLeftMac).toHaveBeenCalledOnce();

      // Notification forwarding
      expect(
        await host.notificationSender.send({ id: "2", kind: "agent_message", title: "Done", body: "All set" }),
      ).toEqual({ sent: true });
      expect(sentNotifications).toHaveLength(1);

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
      expect(Buffer.concat(parts).toString("utf8")).toBe("hello");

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
