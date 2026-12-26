/** Parts of archiving that need a chat or an importer to misbehave. */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChatSessionState, ImportedSessionRecord } from "@gomsoon/protocol";
import { SessionImportService } from "../sessions/session-importer.js";
import { RemovingFolders } from "./removing.js";
import { WorktreeService, type WorktreeServiceDeps } from "./service.js";
import { commit, git, makeSandbox, useTestGitConfig, type Sandbox } from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;
let service: WorktreeService | undefined;
beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());
beforeEach(() => {
  sandbox = makeSandbox();
});
afterEach(() => {
  service?.close();
  sandbox.remove();
});

async function setUp(
  chats: (workspaceId: string) => string[],
  archiveChat: WorktreeServiceDeps["archiveChat"],
  imported: (workspaceId: string) => string[] = () => [],
  createTerminal: () => void = () => {},
  isAwaiting: (sessionId: string) => boolean = () => false,
  stopWaiting: (sessionId: string) => Promise<void> = async () => {},
) {
  const homeDir = join(sandbox.dir, "home");
  const workspaces = await SessionImportService.create({ homeDir });
  let made = "";
  if (imported("x").length > 0) {
    // Records of chats that were imported and never opened.
    workspaces.listImportedSessions = () =>
      imported(made).map((id) => ({ id, workspaceId: made, cwd: "" }) as ImportedSessionRecord);
  }
  service = new WorktreeService({
    homeDir,
    workspaces,
    chat: {
      listSessions: () =>
        chats(made).map((sessionId) => ({ sessionId, workspaceId: made, cwd: "" }) as ChatSessionState),
      isBusy: () => false,
      cancelTurn: async () => false,
    },
    archiveChat,
    isAwaiting,
    stopWaiting,
    terminals: {
      list: () => [],
      create: () => {
        createTerminal();
        return { id: "t" } as never;
      },
      kill: () => true,
    },
    removing: new RemovingFolders(),
  });
  const { workspace } = await service.create(sandbox.repo, {
    branch: { kind: "new", name: "topic" },
  });
  made = workspace.id;
  return { service, workspace, workspaces };
}

it("gives only one simultaneous chat the naming attempt, even across a restart", async () => {
  const { service, workspaces } = await setUp(() => [], async () => {});
  const { workspace } = await service.create(sandbox.repo, { branch: { kind: "new" } });
  const claims = await Promise.all([workspaces.claimNamingAttempt(workspace.id), workspaces.claimNamingAttempt(workspace.id)]);
  expect(claims.map((c) => c?.pendingBranch)).toEqual([workspace.git?.branch, undefined]);
  const reopened = await SessionImportService.create({ homeDir: join(sandbox.dir, "home") });
  expect(await reopened.claimNamingAttempt(workspace.id)).toBeNull();
});

it("keeps a custom workspace label even when it changes during naming", async () => {
  const { workspace, workspaces } = await setUp(() => [], async () => {});
  const first = workspaces.renameWorkspace(workspace.id, "My label");
  const second = workspaces.renameWorkspace(workspace.id, "fix-login", workspace.name);
  await Promise.all([first, second]);
  expect(workspaces.getWorkspace(workspace.id)?.name).toBe("My label");
});

it("stops naming when a locked worktree is archived but kept", async () => {
  const { service } = await setUp(() => [], async () => {});
  const { workspace } = await service.create(sandbox.repo, { branch: { kind: "new" } });
  const start = await service.prepareBranchNaming(workspace.id);
  const started = new Promise<AbortSignal>((resolve) => {
    start!(async (signal) => {
      resolve(signal);
      return new Promise((done) => signal.addEventListener("abort", () => done("fix-login")));
    });
  });
  const signal = await started;
  try {
    git(sandbox.repo, "worktree", "lock", workspace.cwd);
    expect(await service.archive(workspace.id, { force: true })).toMatchObject({ removedFolder: false });
    expect(signal.aborted).toBe(true);
  } finally {
    service.close();
  }
});

describe("archiving a worktree workspace", () => {
  it("archives every chat even when one fails", async () => {
    const archived: string[] = [];
    const { service, workspace } = await setUp(
      () => ["a", "b"],
      async (id) => {
        if (id === "a") throw new Error("disk full");
        archived.push(id);
      },
    );
    expect(await service.archive(workspace.id)).toMatchObject({ removedFolder: true });
    expect(archived).toEqual(["b"]);
    expect(existsSync(workspace.cwd)).toBe(false);
  });

  it("asks before taking a folder from an agent that waits for its subagents", async () => {
    const { service, workspace } = await setUp(
      () => ["lead"],
      async () => {},
      undefined,
      undefined,
      () => true,
    );
    expect(await service.removal(workspace.id)).toMatchObject({
      runningChats: 1,
      needsConfirmation: true,
    });
  });

  it("ends what a waiting agent waits for, so that it takes no further turn", async () => {
    const stopped: string[] = [];
    const { service, workspace } = await setUp(
      () => ["lead"],
      async () => {},
      undefined,
      undefined,
      () => true,
      async (id) => void stopped.push(id),
    );
    await service.archive(workspace.id, { force: true });
    expect(stopped).toEqual(["lead"]);
  });

  it("counts and archives imported chats that were never opened", async () => {
    const archived: string[] = [];
    const { service, workspace } = await setUp(
      () => [],
      async (id) => void archived.push(id),
      () => ["imported-1"],
    );
    expect(await service.removal(workspace.id)).toMatchObject({ chats: 1 });
    await service.archive(workspace.id);
    expect(archived).toEqual(["imported-1"]);
  });
});

describe("answering the setup question", () => {
  const askFor = () => {
    commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { setup: "true" } }));
    git(sandbox.repo, "push", "-q", "origin", "main");
  };
  const setUpAsking = async (createTerminal: () => void) => {
    askFor();
    const made = await setUp(() => [], async () => {}, undefined, createTerminal);
    const { hash } = made.workspace.worktree!.pendingSetup!;
    return { ...made, decision: { hash, run: true } };
  };

  it("keeps the question when the commands do not start", async () => {
    let broken = true;
    const { service, workspace, workspaces, decision } = await setUpAsking(() => {
      if (broken) throw new Error("no shell");
    });
    await expect(service.decideSetup(workspace.id, decision)).rejects.toThrow("no shell");
    expect(workspaces.getWorkspace(workspace.id)?.worktree?.pendingSetup).toBeDefined();
    broken = false;
    expect(await service.decideSetup(workspace.id, decision)).toMatchObject({ status: "running" });
  });

  it("starts nothing when the answer cannot be saved", async () => {
    let started = 0;
    const { service, workspace, workspaces, decision } = await setUpAsking(() => void started++);
    const save = workspaces.setWorktree.bind(workspaces);
    workspaces.setWorktree = () => Promise.reject(new Error("disk full"));
    await expect(service.decideSetup(workspace.id, decision)).rejects.toThrow("disk full");
    expect(started).toBe(0);
    workspaces.setWorktree = save;
  });
});
