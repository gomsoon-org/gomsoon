/** Parts of archiving that need a chat or an importer to misbehave. */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSessionState, ImportedSessionRecord } from "@gomsoon/protocol";
import { SessionImportService } from "../sessions/session-importer.js";
import { RemovingFolders } from "./removing.js";
import { CommandApprovals } from "./setup.js";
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
  vi.restoreAllMocks();
});

async function setUp(
  chats: (workspaceId: string) => string[],
  archiveChat: WorktreeServiceDeps["archiveChat"],
  imported: (workspaceId: string) => string[] = () => [],
  createTerminal: () => void = () => {},
  isAwaiting: (sessionId: string) => boolean = () => false,
  stopWaiting: (sessionId: string) => Promise<void> = async () => {},
  extra: { stop?: () => Promise<void>; refusesSetup?: WorktreeServiceDeps["refusesSetup"]; exited?: () => Promise<void> } = {},
) {
  const homeDir = join(sandbox.dir, "home");
  const workspaces = await SessionImportService.create({ homeDir });
  let made = "";
  if (imported("x").length > 0) {
    // Records of chats that were imported and never opened.
    workspaces.listImportedSessions = () =>
      imported(made).map((id) => ({ id, workspaceId: made, cwd: "" }) as ImportedSessionRecord);
  }
  const removing = new RemovingFolders();
  service = new WorktreeService({
    homeDir,
    workspaces,
    chat: {
      listSessions: () =>
        chats(made).map((sessionId) => ({ sessionId, workspaceId: made, cwd: "" }) as ChatSessionState),
      isBusy: () => false,
      stopForArchive: extra.stop ?? (async () => {}),
    },
    archiveChat,
    restoreChat: async () => {},
    isAwaiting,
    stopWaiting,
    terminals: {
      list: () => [],
      create: () => {
        createTerminal();
        return { id: "t" } as never;
      },
      kill: () => true,
      exited: extra.exited ?? (async () => {}),
    },
    removing,
    refusesSetup: extra.refusesSetup,
  });
  const { workspace } = await service.create(sandbox.repo, {
    branch: { kind: "new", name: "topic" },
  });
  made = workspace.id;
  return { service, workspace, workspaces, removing };
}

it("holds plain folders throughout archival and releases them afterwards", async () => {
  const { service, workspaces, removing } = await setUp(() => [], async () => {});
  const { workspace } = await workspaces.createWorkspace({ cwd: sandbox.repo });
  const done = service.archive(workspace.id);
  const held = removing.has(workspace.cwd);
  const nested = removing.has(join(workspace.cwd, "other"));
  await done;
  expect(held).toBe(true);
  expect(nested).toBe(false);
  expect(removing.has(workspace.cwd)).toBe(false);
});

it("does not run cleanup on the host when sharing starts before removal", async () => {
  commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { teardown: "touch cleaned" } }));
  git(sandbox.repo, "push", "-q", "origin", "main");
  let sharing = false;
  const { service, workspace } = await setUp(
    () => [], async () => {}, () => [], () => {}, () => false, async () => {},
    { refusesSetup: () => sharing },
  );
  const { confirmation } = await service.removal(workspace.id);
  sharing = true;
  await expect(service.archive(workspace.id, { confirm: confirmation, teardown: "run" }))
    .rejects.toThrow(/shared project/);
  expect(existsSync(workspace.cwd)).toBe(true);
  expect(existsSync(join(workspace.cwd, "cleaned"))).toBe(false);
});


it("blocks cleanup before it runs while a plugin still holds the worktree", async () => {
  commit(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { teardown: "touch cleaned" } }));
  git(sandbox.repo, "push", "-q", "origin", "main");
  const { service, workspace, removing } = await setUp(() => [], async () => {});
  const finish = removing.beginTool(workspace.cwd);
  const { confirmation } = await service.removal(workspace.id);
  await expect(service.archive(workspace.id, { confirm: confirmation, teardown: "run" })).rejects.toThrow(/plugin tool/);
  expect(existsSync(join(workspace.cwd, "cleaned"))).toBe(false);
  finish();
});

it("keeps an idle worktree when cleanup commands appear after it was examined", async () => {
  const { service, workspace } = await setUp(() => [], async () => {});
  vi.spyOn(service, "holdsIgnored").mockImplementation(async () => {
    await writeFile(join(sandbox.repo, "gomsoon.json"), JSON.stringify({ worktree: { teardown: "touch cleaned" } }));
    return false;
  });
  expect(await service.archive(workspace.id, { idleOnly: true })).toMatchObject({ status: "blocked" });
  expect(existsSync(workspace.cwd)).toBe(true);
});

it("releases an idle worktree that holds nothing", async () => {
  const { service, workspace } = await setUp(() => [], async () => {});
  expect(await service.archive(workspace.id, { idleOnly: true })).toMatchObject({ status: "archived" });
  expect(existsSync(workspace.cwd)).toBe(false);
});

it("refuses removal while a tool can still write under the folder", async () => {
  const { service, workspace, removing } = await setUp(() => [], async () => {});
  const finish = removing.beginTool(join(workspace.cwd, "sub"));
  await expect(service.archive(workspace.id, { force: true })).rejects.toThrow(/plugin tool/);
  expect(existsSync(workspace.cwd)).toBe(true);
  finish();
  await service.archive(workspace.id, { force: true });
  expect(existsSync(workspace.cwd)).toBe(false);
});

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

  it("fetches the remote base on archive when local refs are stale after a squash merge", async () => {
    const { service, workspace } = await setUp(() => [], async () => {});
    commit(workspace.cwd, "cart.ts", "squash me\n", "feat: squash me");
    // Squash-merge from a separate clone so sandbox.repo's origin/main stays stale.
    const other = join(sandbox.dir, "other-clone");
    git(sandbox.dir, "clone", "-q", sandbox.remote, other);
    git(workspace.cwd, "push", "-q", "origin", "topic");
    git(other, "fetch", "-q", "origin", "topic");
    git(other, "merge", "-q", "--squash", "origin/topic");
    git(other, "commit", "-qm", "feat: squash me (#1)");
    git(other, "push", "-q", "origin", "main");
    git(other, "push", "-q", "origin", "--delete", "topic");
    // sandbox.repo still has the old origin/main and stale origin/topic gone on remote.
    git(sandbox.repo, "update-ref", "-d", "refs/remotes/origin/topic");

    const localMainBefore = git(sandbox.repo, "rev-parse", "refs/heads/main").trim();
    expect(await service.removal(workspace.id)).toMatchObject({
      commits: { count: 0, subjects: [] },
      needsConfirmation: false,
    });
    expect(git(sandbox.repo, "rev-parse", "refs/heads/main").trim()).toBe(localMainBefore);
    expect(await service.archive(workspace.id)).toMatchObject({
      status: "archived",
      removedFolder: true,
    });
  });

  it("falls back to local refs when the remote cannot be reached during archive", async () => {
    const { service, workspace } = await setUp(() => [], async () => {});
    commit(workspace.cwd, "cart.ts", "local only\n", "unpushed work");
    git(sandbox.repo, "remote", "set-url", "origin", join(sandbox.dir, "missing-remote.git"));

    expect(await service.removal(workspace.id)).toMatchObject({
      commits: { count: 1, subjects: ["unpushed work"] },
      needsConfirmation: true,
    });
  });

  it("refreshes the remote base when a worktree chat turn finishes", async () => {
    const { service, workspace } = await setUp(() => [], async () => {});
    const other = join(sandbox.dir, "other-clone");
    git(sandbox.dir, "clone", "-q", sandbox.remote, other);
    commit(other, "cart.ts", "remote update\n", "remote update");
    git(other, "push", "-q", "origin", "main");
    const remoteMain = git(other, "rev-parse", "HEAD").trim();
    expect(git(sandbox.repo, "rev-parse", "refs/remotes/origin/main").trim()).not.toBe(remoteMain);

    const session = (status: ChatSessionState["status"], activeTurnId: string | null) => ({
      type: "chat_session_updated" as const,
      session: {
        sessionId: "chat-1",
        workspaceId: workspace.id,
        cwd: workspace.cwd,
        status,
        activeTurnId,
      } as ChatSessionState,
    });
    service.onChatEvent(session("running", "turn-1"));
    service.onChatEvent(session("idle", null));
    await vi.waitFor(() => {
      expect(git(sandbox.repo, "rev-parse", "refs/remotes/origin/main").trim()).toBe(remoteMain);
    }, { timeout: 5_000 });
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
    expect(workspaces.getWorkspace(workspace.id)?.worktree?.pendingSetup?.startError).toContain("no shell");
    broken = false;
    expect(await service.decideSetup(workspace.id, decision)).toMatchObject({ status: "running" });
  });

  it("keeps the reason when the saved approvals cannot be read", async () => {
    const { service, workspaces } = await setUpAsking(() => { throw new Error("unexpected start"); });
    await writeFile(join(sandbox.dir, "home", "worktree-setup.json"), "{");
    const next = await service.create(sandbox.repo, { branch: { kind: "new", name: "second" } });
    expect(next.setup.status).toBe("needs_approval");
    expect(workspaces.getWorkspace(next.workspace.id)?.worktree?.pendingSetup?.startError).toContain("worktree-setup.json");
  });

  it("keeps the reason when saving the approval alone fails", async () => {
    let starts = 0;
    const { service, workspace, workspaces, decision } = await setUpAsking(() => void starts++);
    await mkdir(join(sandbox.dir, "home", "worktree-setup.json.tmp"));
    await expect(service.decideSetup(workspace.id, decision)).rejects.toThrow("EISDIR");
    expect(starts).toBe(0);
    expect(workspaces.getWorkspace(workspace.id)?.worktree?.pendingSetup?.startError).toContain("EISDIR");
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

describe("setup commands and a project being shared", () => {
  const ask = async () => {
    await writeFile(join(sandbox.repo, "gomsoon.json"), JSON.stringify({ worktree: { setup: "true" } }));
    git(sandbox.repo, "add", "gomsoon.json");
    git(sandbox.repo, "commit", "-m", "ask for setup");
  };
  const none = [() => [], async () => {}, () => []] as const;

  it("starts none when sharing began while the approval was looked up", async () => {
    let sharing = false;
    const created = vi.fn();
    const { service } = await setUp(...none, created, () => false, async () => {}, {
      refusesSetup: () => sharing,
    });
    await ask();
    vi.spyOn(CommandApprovals.prototype, "has").mockImplementation(async () => {
      sharing = true;
      return true;
    });

    const made = await service.create(sandbox.repo, { branch: { kind: "new" } });
    expect(made.setup.status).toBe("needs_approval");
    expect(created).not.toHaveBeenCalled();
  });

  it("counts commands from the moment they are accepted until their shell ends", async () => {
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const { service } = await setUp(...none, () => {}, () => false, async () => {}, { exited: () => ended });
    await ask();
    const made = await service.create(sandbox.repo, { branch: { kind: "new" } });
    let counted = 0;
    vi.spyOn(CommandApprovals.prototype, "allow").mockImplementation(async () => {
      counted = service.runningSetups().length;
    });

    const hash = made.setup.status === "needs_approval" ? made.setup.hash : "";
    expect((await service.decideSetup(made.workspace.id, { hash, run: true })).status).toBe("running");
    expect(counted).toBe(1);
    expect(service.runningSetups()).toMatchObject([
      { folder: made.workspace.cwd, repository: join(sandbox.repo, ".git") },
    ]);
    end();
    await service.runningSetups()[0]!.ended;
    expect(service.runningSetups()).toEqual([]);
  });

  it("forgets commands that could not be started", async () => {
    let failing = false;
    const { service } = await setUp(...none, () => {
      if (failing) throw new Error("no terminal");
    });
    await ask();
    const made = await service.create(sandbox.repo, { branch: { kind: "new" } });
    failing = true;
    const hash = made.setup.status === "needs_approval" ? made.setup.hash : "";
    await expect(service.decideSetup(made.workspace.id, { hash, run: true })).rejects.toThrow("no terminal");
    expect(service.runningSetups()).toEqual([]);
  });
});

it("keeps the checkout and workspace if a provider could not stop", async () => {
  const archive = vi.fn();
  const { service, workspace, workspaces } = await setUp(
    () => ["chat"], archive, undefined, undefined, undefined, undefined,
    { stop: async () => { throw new Error("Still running"); } },
  );
  const { confirmation } = await service.removal(workspace.id);
  await expect(service.archive(workspace.id, { confirm: confirmation })).rejects.toThrow("Still running");
  expect(archive).not.toHaveBeenCalled();
  expect(existsSync(workspace.cwd)).toBe(true);
  expect(workspaces.getWorkspace(workspace.id)?.archivedAt).toBeFalsy();
});
