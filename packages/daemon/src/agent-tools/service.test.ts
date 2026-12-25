import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ChatRuntimeManager } from "../chat/chat-runtime.js";
import { AgentToolsService, type AgentToolsOptions } from "./service.js";

it("stops a turn that started while an imported chat was being archived", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "gomsoon-archive-"));
  let running = false;
  const chat = {
    peekSession: () => null,
    cancelTurn: async () => {
      running = false;
      return true;
    },
  };
  const service = new AgentToolsService({
    homeDir,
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
  await rm(homeDir, { recursive: true, force: true });
});
