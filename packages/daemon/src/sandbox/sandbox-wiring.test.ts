import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema, type WorkspaceRecord } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "../chat/chat-runtime.js";
import { SessionImportService } from "../sessions/session-importer.js";
import { ScheduleService } from "../schedules/service.js";
import { createScheduleStore } from "../schedules/store.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("OS sandbox wiring across workspaces, chats, and schedules", () => {
  it("persists workspace sandboxMode via SessionImportService", async () => {
    const home = tempDir("gomsoon-ws-sb-home-");
    const folder = tempDir("gomsoon-ws-sb-dir-");
    const svc = await SessionImportService.create({ homeDir: home });
    const { workspace } = await svc.createWorkspace({ cwd: folder });
    expect(workspace.sandboxMode).toBeUndefined();

    const enabled = await svc.setWorkspaceSandboxMode(workspace.id, "workspace-write");
    expect(enabled?.sandboxMode).toBe("workspace-write");
    expect(svc.getWorkspace(workspace.id)?.sandboxMode).toBe("workspace-write");

    const disabled = await svc.setWorkspaceSandboxMode(workspace.id, "off");
    expect(disabled?.sandboxMode).toBeUndefined();
    expect(svc.getWorkspace(workspace.id)?.sandboxMode).toBeUndefined();
  });

  it("updates chat sandboxMode override and fails closed when sandbox-exec cannot initialize", async () => {
    const home = tempDir("gomsoon-chat-sb-home-");
    const wsDir = tempDir("gomsoon-chat-sb-ws-");
    const workspace: WorkspaceRecord = {
      id: "ws-1",
      name: "demo",
      cwd: wsDir,
      sandboxMode: "workspace-write",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const baseConfig = DaemonConfigSchema.parse({});
    const runtime = await ChatRuntimeManager.create({
      homeDir: home,
      getConfig: () => ({
        ...baseConfig,
        providers: {
          ...baseConfig.providers,
          claude: { ...baseConfig.providers.claude, enabled: true, command: process.execPath },
        },
      }),
      resolveWorkspace: (id: string) => (id === workspace.id ? workspace : null),
      sandboxOptions: {
        platform: "darwin",
        sandboxExecPath: join(wsDir, "missing-sandbox-exec"),
      },
    });

    try {
      const session = await runtime.createSession({
        workspaceId: workspace.id,
        provider: "claude",
      });
      expect(session.sandboxMode).toBeUndefined();

      // Explicit chat override to off, then back to null (inherit)
      const offState = await runtime.updateSettings(session.sessionId, { sandboxMode: "off" });
      expect(offState.sandboxMode).toBe("off");

      const inheritState = await runtime.updateSettings(session.sessionId, { sandboxMode: null });
      expect(inheritState.sandboxMode).toBeUndefined();

      // Sending a turn while inheriting workspace-write must fail closed because sandboxExecPath is missing
      await runtime.sendTurn(session.sessionId, { prompt: "hello" });

      const deadline = Date.now() + 5_000;
      let latest = runtime.peekSession(session.sessionId);
      while (latest && latest.status === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        latest = runtime.peekSession(session.sessionId);
      }
      expect(latest?.status).toBe("error");
      expect(latest?.error).toMatch(/sandbox/i);
    } finally {
      await runtime.dispose();
    }
  });

  it("preserves explicit chat sandboxMode=workspace-write across sendTurn even when workspace is off", async () => {
    const home = tempDir("gomsoon-chat-override-home-");
    const wsDir = tempDir("gomsoon-chat-override-ws-");
    const workspace: WorkspaceRecord = {
      id: "ws-off",
      name: "demo-off",
      cwd: wsDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const baseConfig = DaemonConfigSchema.parse({});
    const runtime = await ChatRuntimeManager.create({
      homeDir: home,
      getConfig: () => ({
        ...baseConfig,
        providers: {
          ...baseConfig.providers,
          claude: { ...baseConfig.providers.claude, enabled: true, command: process.execPath },
        },
      }),
      resolveWorkspace: (id: string) => (id === workspace.id ? workspace : null),
      sandboxOptions: {
        platform: "darwin",
        sandboxExecPath: join(wsDir, "missing-sandbox-exec"),
      },
    });

    try {
      const session = await runtime.createSession({
        workspaceId: workspace.id,
        provider: "claude",
        sandboxMode: "workspace-write",
      });
      expect(session.sandboxMode).toBe("workspace-write");

      await runtime.sendTurn(session.sessionId, { prompt: "hello" });

      const deadline = Date.now() + 5_000;
      let latest = runtime.peekSession(session.sessionId);
      while (latest && latest.status === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        latest = runtime.peekSession(session.sessionId);
      }
      expect(latest?.sandboxMode).toBe("workspace-write");
      expect(latest?.status).toBe("error");
      expect(latest?.error).toMatch(/sandbox/i);
    } finally {
      await runtime.dispose();
    }
  });

  it("persists schedule sandboxMode on create and update", async () => {
    const home = tempDir("gomsoon-sch-sb-home-");
    const folder = tempDir("gomsoon-sch-sb-dir-");
    const service = new ScheduleService({
      store: createScheduleStore(join(home, "schedules.json")),
      runner: {
        createChat: async () => "chat-1",
        runPrompt: async () => ({ status: "succeeded", error: null }),
        interrupted: async () => undefined,
        archive: async () => undefined,
      },
      now: () => new Date("2027-01-03T00:00:00Z"),
    });
    await service.start();

    try {
      const created = await service.create({
        name: "Nightly check",
        prompt: "Run tests",
        cwd: folder,
        provider: "claude",
        cron: "0 9 * * *",
        timeZone: "UTC",
        sandboxMode: "workspace-write",
      });
      expect(created.sandboxMode).toBe("workspace-write");

      const updated = await service.update(created.id, { sandboxMode: null });
      expect(updated.sandboxMode).toBeNull();
    } finally {
      await service.close();
    }
  });
});
