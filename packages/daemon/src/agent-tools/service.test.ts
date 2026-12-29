import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ChatRuntimeManager } from "../chat/chat-runtime.js";
import { AgentToolsService, type AgentToolsOptions } from "./service.js";
import { AgentNotifications } from "./notifications.js";

it("stops a turn that started while an imported chat was being archived", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-archive-"));
  let running = false;
  const chat = {
    beginArchive: () => () => {},
    peekSession: () => null,
    stopForArchive: async () => {
      running = false;
      return true;
    },
  };
  const closeChat = vi.fn();
  const service = new AgentToolsService({
    homeDir,
    terminals: { closeChat },
    getConfig: () => ({}),
    workspaces: {
      archiveSession: async (id: string) => {
        running = true;
        return { id };
      },
    },
  } as unknown as AgentToolsOptions);
  await service.attach(chat as unknown as ChatRuntimeManager, {} as never);
  await service.setImportedArchived("sess-1", true);
  expect(running).toBe(false);
  expect(closeChat).toHaveBeenCalledExactlyOnceWith("sess-1");
  await rm(homeDir, { recursive: true, force: true });
});

it.each([1, 2])("leaves an imported chat visible when stop %i fails", async (failure) => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-stop-"));
  let archived = false;
  let attempts = 0;
  const closeChat = vi.fn();
  const service = new AgentToolsService({
    homeDir, terminals: { closeChat }, getConfig: () => ({}),
    workspaces: {
      archiveSession: async (id: string) => { archived = true; return { id }; },
      unarchiveSession: async (id: string) => { archived = false; return { id }; },
    },
  } as unknown as AgentToolsOptions);
  try {
    await service.attach({
      beginArchive: () => () => {},
      peekSession: () => null,
      stopForArchive: async () => {
        if (++attempts === failure) throw new Error("Stop failed");
        return false;
      },
    } as unknown as ChatRuntimeManager, {} as never);
    await expect(service.setImportedArchived("sess-1", true)).rejects.toThrow("Stop failed");
    expect(archived).toBe(false);
    expect(closeChat).not.toHaveBeenCalled();
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

it("undoes the runtime archive if the imported index cannot be saved", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-index-"));
  const restore = vi.fn();
  const service = new AgentToolsService({
    homeDir, getConfig: () => ({}),
    workspaces: { archiveSession: async () => { throw new Error("Index unavailable"); } },
  } as unknown as AgentToolsOptions);
  try {
    await service.attach({
      isArchived: () => false, archiveSession: async () => {}, unarchiveSession: restore,
    } as unknown as ChatRuntimeManager, {} as never);
    await expect(service.archiveChat("demo")).rejects.toThrow("Index unavailable");
    expect(restore).toHaveBeenCalledWith("demo");
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

it("holds off restore until the imported index write finishes", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-lock-"));
  let finish!: () => void;
  const saving = new Promise<void>(resolve => { finish = resolve; });
  const service = new AgentToolsService({
    homeDir, getConfig: () => ({}),
    workspaces: { archiveSession: () => saving, unarchiveSession: async () => null },
  } as unknown as AgentToolsOptions);
  try {
    await service.attach({
      isArchived: () => false, peekSession: () => null, archiveSession: async () => {},
    } as unknown as ChatRuntimeManager, {} as never);
    const pending = service.archiveChat("one");
    await expect(service.setImportedArchived("one", false)).rejects.toThrow("Archive in progress");
    finish();
    await pending;
    await expect(service.setImportedArchived("one", false)).resolves.toBeNull();
  } finally {
    finish();
    await rm(homeDir, { recursive: true, force: true });
  }
});

it("reports when another chat is watching a session", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-watched-"));
  try {
    const notifications = await AgentNotifications.load(join(homeDir, "notifications.json"), {
      describe: () => null,
      isBusy: () => false,
      deliver: async () => {},
    });
    expect(notifications.isWatched("child")).toBe(false);
    await notifications.watch({ watcherId: "parent", agentId: "child", turnId: "turn-1" });
    expect(notifications.isWatched("child")).toBe(true);
    expect(notifications.isWatched("parent")).toBe(false);
    await notifications.unwatchTurn("turn-1");
    expect(notifications.isWatched("child")).toBe(false);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});
