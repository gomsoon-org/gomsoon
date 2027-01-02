/**
 * Worktrees of a shared project: who may make and remove one, and what a new one
 * may show. Sharing, membership, the journal, history, git, the workspace list
 * and the worktree service are the real ones, on folders made here. Terminals,
 * chats, the VM and the provider are stand-ins, so no agent or shell is started.
 */
import { setRunAccess } from "./ai-fixture.test-support.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Actor, ChatSessionState, TeamEvent, TeamRequest } from "@gomsoon/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionImportService } from "../sessions/session-importer.js";
import { RemovingFolders } from "../worktrees/removing.js";
import { WorktreeService, type WorktreeServiceDeps } from "../worktrees/service.js";
import { CommandApprovals, commandHash } from "../worktrees/setup.js";
import { startDaemon } from "../index.js";
import { refuseSignals } from "../test-support.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { grantFile } from "./files.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import type { Guest } from "./guest.js";
import { history } from "./history.js";
import { listAllowed } from "./ignore.js";
import { transact } from "./journal.js";
import { actorFor, endShare, removeMember } from "./roster.js";
import { createSharing, type Sharing } from "./share.js";
import { createTree, mayManage } from "./trees.js";
import { accept } from "./turns.js";

/** Run right before a surveyed file is opened to be read. */
const beforeRead = vi.hoisted(() => ({ run: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      const realSync = handle.sync.bind(handle);
      // Skip physical fsync on throwaway temp dirs while preserving closed-fd errors.
      handle.sync = async () => {
        if (handle.fd < 0) await realSync();
      };
      return handle;
    },
  };
});
vi.mock("./files.js", async (original) => {
  const real = await original<typeof import("./files.js")>();
  return {
    ...real,
    openSeen: (...args: Parameters<typeof real.openSeen>) => {
      beforeRead.run?.(args[1]);
      return real.openSeen(...args);
    },
  };
});

/**
 * Nothing but git can be started from this file, by the daemon either, so there
 * is never a process for anything to end.
 */
const refused = vi.hoisted(() => [] as string[]);
/** Run once, right after git has listed the files that a new worktree asks for. */
const afterListing = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
/** Run right before each git command. */
const onGit = vi.hoisted(() => ({ run: undefined as ((args: string[], cwd: string) => void) | undefined }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const refuse = (command: string) => {
    refused.push(command);
    throw Object.assign(new Error("Nothing is started in these tests"), { code: "ENOENT" });
  };
  return {
    ...real,
    spawn: refuse,
    execFile: (command: string, ...rest: unknown[]) => {
      if (command !== "git") return refuse(command);
      onGit.run?.(rest[0] as string[], (rest[1] as { cwd: string }).cwd);
      const run = afterListing.run;
      if (run && (rest[0] as string[]).some((arg) => arg.startsWith("--exclude-from="))) {
        const done = rest.pop() as (...args: unknown[]) => void;
        afterListing.run = undefined;
        rest.push((...args: unknown[]) => { run(); done(...args); });
      }
      return (real.execFile as (...args: unknown[]) => unknown)(command, ...rest);
    },
  };
});

let root: string;
let home: string;
let repo: string;
let workspaces: SessionImportService;
let removing: RemovingFolders;
let sharing: Sharing;
let service: WorktreeService;
/** The shared workspace, and the workspace that shows the repository's top. */
let project: string;
let share: string;
let owner: Actor;
let member: Actor;
let requests = 0;
const shells: string[] = [];
/** The host's own chats, as shared projects are told of them. */
const chats: { id: string; cwd: string; archived: boolean }[] = [];
const scripts = new Map<string, (work: string) => Promise<void>>();
const unfinished = new Set<() => void>();
/** Holds back the listing of a new workspace, so that a creation can be caught half way. */
let listing: Promise<void> | undefined;
/** Stands in for whatever stops the listing of a new workspace. */
let interrupt: ((cwd: string) => never) | undefined;

const git = (cwd: string, ...args: string[]) => execFileSync(
  "git", ["-c", "user.name=Dev", "-c", "user.email=dev@localhost", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, stdio: "pipe", encoding: "utf8" },
);

async function write(folder: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
}

function commitAll(message: string) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

async function openGuest() {
  const work = await mkdtemp(join(root, "vm-"));
  const sources: string[] = [];
  return {
    work,
    stage: async (from: string) => {
      sources.push(from);
      await cp(from, work, { recursive: true, verbatimSymlinks: true });
    },
    collect: async (into: string) => {
      const writer = await resultWriter(into, ...sources);
      for await (const frame of await sourceFrames(work)) await writer.add(frame);
      await writer.finish();
      return writer.links;
    },
    close: async () => {},
  } as unknown as Guest;
}

/** The daemon's parts as they are put together at startup. */
async function boot() {
  workspaces = await SessionImportService.create({
    homeDir: home,
    onWorkspaceOpened: (workspace) => sharing.trees.opened(workspace),
  });
  removing = new RemovingFolders();
  sharing = createSharing({
    homeDir: home,
    workspaces: { allWorkspaces: () => workspaces.allWorkspaces(), settled: () => workspaces.settled() },
    chats: {
      list: () => chats, isBusy: () => false, isArchived: () => false,
      read: async () => ({ state: { messages: [] } as unknown as ChatSessionState, truncated: false }),
      waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
    },
    automations: async () => [],
    setups: () => service?.runningSetups() ?? [],
    trees: {
      knows: (folder) => workspaces.knowsFolder(folder),
      add: async (input) => {
        await listing;
        interrupt?.(input.cwd);
        return workspaces.addWorktreeWorkspace(input);
      },
      removing: removing.has,
    },
    runtime: {
      openGuest,
      bindGuest: async () => () => {},
      providers: {
        codex: async function* (guest, _who, prompt) {
          await scripts.get(prompt)!((guest as unknown as { work: string }).work);
          yield "done";
        },
      },
    },
  });
  await sharing.open();
  service = new WorktreeService({
    homeDir: home,
    workspaces,
    chat: { listSessions: () => [], isBusy: () => false, stopForArchive: async () => {} },
    isAwaiting: () => false,
    stopWaiting: async () => {},
    archiveChat: async () => {},
    restoreChat: async () => {},
    // No terminal ever runs here, so there is none that would have to be ended.
    terminals: {
      list: () => [],
      create: (input: { cwd: string }) => {
        shells.push(input.cwd);
        return { id: "t" };
      },
      exited: async () => {},
    } as unknown as WorktreeServiceDeps["terminals"],
    removing,
    refusesSetup: sharing.blocksSetup,
    team: sharing.trees,
  });
}

async function shutdown() {
  service.close();
  await sharing.close();
}

async function restart() {
  await shutdown();
  await boot();
}

async function admit(device: string, name: string) {
  const link = await createInvite(owner);
  await enroll(share, link.invite, device, name, link.secret);
  await approveInvite(owner, link.invite, device);
  return setRunAccess(owner, (await actorFor(share, device))!);
}

/** Shares a folder of the repository, the whole of it unless said otherwise. */
async function shareFolder(below = "") {
  project = (await workspaces.createWorkspace({ cwd: join(repo, below) })).workspace.id;
  const preview = await sharing.preview(project);
  share = await sharing.startShare(project, preview.preview);
  owner = (await actorFor(share, "host"))!;
  member = await admit("device-b", "Sam");
}

const workspaceOf = (id: string) => workspaces.getWorkspace(id)!;
const worktrees = () => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)!.length;
const branches = () => git(repo, "branch", "--format=%(refname:short)").trim().split("\n").sort();
const treeStates = async (actor = owner) => (await history(actor, 0)).flatMap((event: TeamEvent) =>
  event.type === "state" && event.body.of === "tree" ? [event.body] : []);
const stateOf = async (tree: string) => (await treeStates()).filter((state) => state.tree === tree).map((s) => s.state);

/** Nothing was left behind by a creation that was refused. */
async function expectNothingMade(before: { worktrees: number; branches: string[]; workspaces: number }) {
  expect(worktrees()).toBe(before.worktrees);
  expect(branches()).toEqual(before.branches);
  expect(workspaces.allWorkspaces()).toHaveLength(before.workspaces);
}
const now = () => ({ worktrees: worktrees(), branches: branches(), workspaces: workspaces.allWorkspaces().length });

/** Asks for one change in a tree and leaves it going until `finish` is called. */
async function begin(actor: Actor, tree: string, change: (work: string) => Promise<unknown>) {
  const prompt = "job-" + ++requests;
  let finish = () => {};
  const holding = new Promise<void>((resolve) => { finish = resolve; });
  unfinished.add(() => finish());
  let wrote = () => {};
  const written = new Promise<void>((resolve) => { wrote = resolve; });
  scripts.set(prompt, async (work) => {
    await change(work);
    wrote();
    await holding;
  });
  const run = await accept(actor, {
    version: 1, share, request: "req-" + ++requests, action: "send",
    body: { tree, chat: null, provider: "codex", text: prompt, mode: "auto" },
  });
  await written;
  const ended = () => vi.waitUntil(async () =>
    (await transact(share, (state) => state.runs!.find((found) => found.id === run)!.reported)), 6_000);
  return { run, finish: async () => { finish(); await ended(); return run; } };
}

let templateRepo: string;

beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  try {
    templateRepo = await realpath(await mkdtemp(join(tmpdir(), "team-trees-template-")));
    await write(templateRepo, {
      "src/app.ts": "export const a = 1;\n",
      "README.md": "# Example\n",
      ".gitignore": "*.local\n.env\n",
    });
    git(templateRepo, "init", "-q", "-b", "main");
    git(templateRepo, "add", "-A");
    git(templateRepo, "commit", "-q", "-m", "start");
    await write(templateRepo, { "private.local": "PRIVATE\n", ".env": "SECRET=1\n" });
  } finally {
    vi.unstubAllEnvs();
  }
});

afterAll(async () => {
  if (templateRepo) await rm(templateRepo, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "team-trees-")));
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
  home = join(root, "home");
  repo = join(root, "repo");
  await mkdir(home, { mode: 0o700 });
  await cp(templateRepo, repo, { recursive: true });
  await boot();
});

afterEach(async () => {
  for (const finish of unfinished) finish();
  unfinished.clear();
  await shutdown();
  scripts.clear();
  shells.length = 0;
  listing = undefined;
  interrupt = undefined;
  afterListing.run = undefined;
  beforeRead.run = undefined;
  onGit.run = undefined;
  chats.length = 0;
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("allows creation without repository management", () => {
  expect(mayManage("member", "create")).toBe(true);
  expect(mayManage("owner", "create")).toBe(true);
  for (const op of ["commit", "push", "remove"] as const) {
    expect(mayManage("member", op)).toBe(false);
    expect(mayManage("owner", op)).toBe(true);
  }
});

describe("a member's new tree", () => {
  it("is listed for the team and apart from the tree it was made from", async () => {
    await shareFolder();
    const tree = await createTree(member, project);

    const made = workspaceOf(tree);
    expect(made.cwd.startsWith(join(home, "worktrees") + "/")).toBe(true);
    expect(made.worktree).toMatchObject({
      base: "main", baseCommit: git(repo, "rev-parse", "main").trim(),
    });
    expect(made.worktree!.pendingSetup).toBeUndefined();
    expect(await listAllowed(member, tree)).toEqual([".gitignore", "README.md", "src/app.ts"]);
    expect(await stateOf(tree)).toEqual(["active"]);
    // No remote is set up for the new branch.
    const branch = git(made.cwd, "branch", "--show-current").trim();
    expect(branch).not.toBe("main");
    expect(() => git(repo, "config", "--get", `branch.${branch}.remote`)).toThrow();

    await write(made.cwd, { "src/only-here.ts": "new\n" });
    expect(await listAllowed(member, tree)).toContain("src/only-here.ts");
    expect(await listAllowed(member, project)).not.toContain("src/only-here.ts");
  });

  it("runs no filter or setup command of the host, even one the owner approved for themselves", async () => {
    const marker = join(root, "ran");
    const globalConfig = join(root, "gitconfig");
    await writeFile(globalConfig, `[filter "mark"]\n\tsmudge = touch '${marker}-global' && cat\n`);
    git(repo, "config", "filter.local.smudge", `touch '${marker}-local' && cat`);
    await write(repo, {
      ".gitattributes": "*.ts filter=mark\n*.md filter=local\n",
      "gomsoon.json": JSON.stringify({ worktree: { setup: "touch ready" } }),
    });
    commitAll("filters");
    await new CommandApprovals(home).allow(join(repo, ".git"), commandHash(["touch ready"]));
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    await shareFolder();

    const tree = await createTree(member, project);
    const made = workspaceOf(tree);
    expect(existsSync(`${marker}-global`)).toBe(false);
    expect(existsSync(`${marker}-local`)).toBe(false);
    expect(await readFile(join(made.cwd, "src/app.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(shells).toEqual([]);
    expect(made.worktree!.pendingSetup).toBeUndefined();
    expect(git(made.cwd, "status", "--porcelain")).toBe("");
  });

  it("gets only the listed files that the owner already lets the team read", async () => {
    await write(repo, { ".worktreeinclude": "*.local\n.env\n" });
    commitAll("include");
    await write(repo, { "allowed.local": "for the team\n" });
    await shareFolder();
    await grantFile(owner, { op: "grant", tree: project, path: "allowed.local", policy: 0 });

    const made = workspaceOf(await createTree(member, project));
    expect(await readFile(join(made.cwd, "allowed.local"), "utf8")).toBe("for the team\n");
    expect(existsSync(join(made.cwd, "private.local"))).toBe(false);
    expect(existsSync(join(made.cwd, ".env"))).toBe(false);
  });

  it("holds only the shared folder when a folder of the repository is shared", async () => {
    await shareFolder("src");
    const tree = await createTree(member, project);

    const made = workspaceOf(tree);
    expect(await listAllowed(member, tree)).toEqual(["app.ts"]);
    expect(await stateOf(tree)).toEqual(["active"]);
    await restart();
    expect(await listAllowed(member, tree)).toEqual(["app.ts"]);
    // The workspace is the whole checkout, so the owner's own removal still works on it.
    expect(await service.archive(tree)).toMatchObject({ status: "archived", removedFolder: true });
    expect(existsSync(made.cwd)).toBe(false);
  });

  it("is refused when the shared folder leads elsewhere in the committed files", async () => {
    await mkdir(join(root, "elsewhere"));
    await write(join(root, "elsewhere"), { "private.txt": "PRIVATE\n" });
    await rm(join(repo, "src"), { recursive: true });
    await symlink(join(root, "elsewhere"), join(repo, "src"));
    commitAll("a link");
    await rm(join(repo, "src"));
    await write(repo, { "src/app.ts": "export const a = 2;\n" });
    await shareFolder("src");
    const before = now();

    await expect(createTree(member, project)).rejects.toMatchObject({ code: "unsupported" });
    await expectNothingMade(before);
  });

  it.each([
    ["an uncommitted rule keeps back a committed file", async () => {
      await write(repo, { ".gomsoonignore": "README.md\n" });
    }],
    ["an uncommitted rule keeps back a committed file that is not there now", async () => {
      await write(repo, { ".gomsoonignore": "README.md\n" });
      await rm(join(repo, "README.md"));
    }],
    ["git no longer tracks a committed file and ignores it", async () => {
      git(repo, "rm", "-q", "--cached", "README.md");
      await writeFile(join(repo, ".gitignore"), "*.local\n.env\nREADME.md\n");
    }],
  ])("is refused when %s", async (_name, change) => {
    await change();
    await shareFolder();
    const before = now();

    await expect(createTree(member, project)).rejects.toMatchObject({ code: "not_allowed" });
    await expectNothingMade(before);
    expect(await treeStates()).toHaveLength(1);
  });

  it("is made only from a tree of the share, by someone who still has access", async () => {
    const other = join(root, "other");
    await write(other, { "secret.txt": "PRIVATE\n" });
    git(other, "init", "-q", "-b", "main");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "private");
    const unrelated = (await workspaces.createWorkspace({ cwd: other })).workspace.id;
    await shareFolder();
    const before = now();

    await expect(createTree(member, unrelated)).rejects.toMatchObject({ code: "not_found" });
    await expect(createTree({ ...member, epoch: member.epoch - 1 }, project)).rejects
      .toMatchObject({ code: "not_allowed" });
    await expect(createTree({ ...member, role: "owner" }, project)).rejects.toMatchObject({ code: "not_allowed" });
    await removeMember(owner, member.member);
    await expect(createTree(member, project)).rejects.toMatchObject({ code: "not_allowed" });
    await expectNothingMade({ ...before });
    expect(git(other, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("is taken back when its maker loses access while it is being made", async () => {
    await shareFolder();
    const before = now();
    const made = createTree(member, project);
    const removed = removeMember(owner, member.member);

    await expect(made).rejects.toMatchObject({ code: "not_allowed" });
    await removed;
    await expectNothingMade(before);
    expect(await treeStates()).toHaveLength(1);
  });

  it("is made once however often the same request arrives, under the name asked for", async () => {
    await shareFolder();
    const request: Extract<TeamRequest, { action: "createTree" }> = {
      version: 1, share, request: "req-tree", action: "createTree", body: { name: "Login fix", from: project },
    };
    const [first, second] = await Promise.all([
      createTree(member, project, request), createTree(member, project, request),
    ]);
    expect(second).toBe(first);
    expect(await createTree(member, project, request)).toBe(first);
    expect(worktrees()).toBe(2);
    expect(workspaceOf(first).name).toBe("Login fix");
    expect((await treeStates()).filter((state) => state.tree === first)).toEqual([
      { of: "tree", tree: first, name: "Login fix", revision: 0, state: "active" },
    ]);
    await expect(createTree(member, project, { ...request, body: { name: "Other", from: project } }))
      .rejects.toMatchObject({ code: "invalid" });
  });

  it("keeps its ID through a new name and a restart", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    await workspaces.renameWorkspace(tree, "After the first chat");
    await restart();

    expect(await listAllowed(member, tree)).toContain("src/app.ts");
    expect(await stateOf(tree)).toEqual(["active"]);
  });

  it("is listed after a restart although the daemon stopped before listing it", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    await shutdown();
    const file = join(home, "team-history", `${share}.json`);
    const events = JSON.parse(await readFile(file, "utf8")) as TeamEvent[];
    await writeFile(file, JSON.stringify(events.slice(0, -1)));
    await boot();

    expect(await stateOf(tree)).toEqual(["active"]);
  });
});

describe("the owner's own new worktree in a shared project", () => {
  it("joins the share without setup commands, filters or personal files", async () => {
    const marker = join(root, "ran");
    const globalConfig = join(root, "gitconfig");
    await writeFile(globalConfig, `[filter "mark"]\n\tsmudge = touch '${marker}' && cat\n`);
    await write(repo, {
      ".gitattributes": "*.ts filter=mark\n",
      ".worktreeinclude": "*.local\n",
      "gomsoon.json": JSON.stringify({ worktree: { setup: "touch ready" } }),
    });
    commitAll("setup");
    await new CommandApprovals(home).allow(join(repo, ".git"), commandHash(["touch ready"]));
    vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
    await shareFolder();

    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });
    expect(made.created).toBe(true);
    expect(made.setup.status).toBe("needs_approval");
    expect(shells).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(made.workspace.cwd, "private.local"))).toBe(false);
    expect(made.warnings).toEqual(["Files listed in .worktreeinclude were not copied: this project is shared"]);
    expect(await stateOf(made.workspace.id)).toEqual(["active"]);
    expect(await listAllowed(member, made.workspace.id)).toContain("src/app.ts");
  });

  it("joins a share of one folder with that folder alone", async () => {
    await shareFolder("src");
    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });

    expect(await listAllowed(member, made.workspace.id)).toEqual(["app.ts"]);
    expect(await stateOf(made.workspace.id)).toEqual(["active"]);
  });

  it("is not listed for the team when it would show a committed file the project keeps back", async () => {
    await write(repo, { ".gomsoonignore": "README.md\n" });
    await shareFolder();
    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });

    expect(made.created).toBe(true);
    expect(made.warnings).toEqual([
      "The team was not given this worktree: it has files that the shared project keeps back",
    ]);
    expect(await treeStates()).toHaveLength(1);
  });

  it("is not listed for the team when another repository has taken the shared one's place", async () => {
    await shareFolder();
    await rename(join(repo, ".git"), join(root, "old-git"));
    git(repo, "init", "-q", "-b", "main");
    commitAll("another project");

    const made = await service.create(repo, { branch: { kind: "new", name: "secret-topic" } });
    expect(made.created).toBe(true);
    const told = await history(member, 0);
    expect(JSON.stringify(told)).not.toContain("secret-topic");
    expect(await treeStates()).toHaveLength(1);
  });

  it("leaves a worktree of an unrelated repository as it always was", async () => {
    await write(repo, { ".worktreeinclude": "*.local\n" });
    commitAll("include");
    await write(join(root, "other"), { "a.txt": "a\n" });
    git(join(root, "other"), "init", "-q", "-b", "main");
    git(join(root, "other"), "add", "-A");
    git(join(root, "other"), "commit", "-q", "-m", "other");
    await shareFolder();
    const before = await history(owner, 0);
    await write(join(root, "other"), { ".worktreeinclude": "a.copy\n", ".gitignore": "a.copy\n", "a.copy": "mine\n" });

    const made = await service.create(join(root, "other"), { branch: { kind: "new", name: "topic" } });
    expect(await readFile(join(made.workspace.cwd, "a.copy"), "utf8")).toBe("mine\n");
    expect(await history(owner, 0)).toEqual(before);
    await expect(listAllowed(member, made.workspace.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("a new tree from one that keeps a committed file back", () => {
  const rule = { ".gomsoonignore": "notes.txt\n" };
  let side: string;
  let from: string;

  /** A shared worktree with a committed file of its own that an uncommitted rule there keeps back. */
  async function shareWithSide(rules: Record<string, string> = rule) {
    side = join(root, "side");
    git(repo, "worktree", "add", "-q", "-b", "side", side);
    await write(side, { "notes.txt": "kept back\n" });
    git(side, "add", "-A");
    git(side, "commit", "-q", "-m", "notes");
    await write(side, rules);
    await shareFolder();
    from = (await workspaces.createWorkspace({ cwd: side })).workspace.id;
    expect(await stateOf(from)).toEqual(["active"]);
  }
  const branchFromSide = (checkout: string) =>
    service.create(checkout, { branch: { kind: "new", name: "topic", base: "side" } });
  const open = async (cwd: string) => { await workspaces.createWorkspace({ cwd }); };
  const withheld = async (tree: string) => {
    await expect(listAllowed(member, tree)).rejects.toMatchObject({ code: "not_found" });
    expect(await stateOf(tree)).toEqual([]);
  };

  it("is refused to a member", async () => {
    await shareWithSide();
    await expect(createTree(member, from)).rejects.toMatchObject({ code: "not_allowed" });
  });

  it.each([
    ["made from that worktree", () => side],
    ["only based on its branch", () => repo],
  ])("is not listed for the team when the owner's is %s", async (_how, checkout) => {
    await shareWithSide();
    const made = await branchFromSide(checkout());

    expect(made.warnings).toContain(
      "The team was not given this worktree: it has files that the shared project keeps back");
    await withheld(made.workspace.id);
  });

  it("stays unlisted when opened again, until the rule is gone", async () => {
    await shareWithSide();
    const made = await branchFromSide(side);
    await open(made.workspace.cwd);
    await withheld(made.workspace.id);
    await restart();
    await open(made.workspace.cwd);
    await withheld(made.workspace.id);

    await rm(join(side, ".gomsoonignore"));
    await open(made.workspace.cwd);
    expect(await listAllowed(member, made.workspace.id)).toContain("notes.txt");
  });

  it("is withheld when the rule appears while the new tree is being checked", async () => {
    await shareWithSide({});
    let looked = false;
    onGit.run = (args, cwd) => {
      if (!args.includes("ls-files")) return;
      looked ||= cwd === side;
      if (!looked || !cwd.startsWith(join(home, "worktrees") + "/")) return;
      onGit.run = undefined;
      writeFileSync(join(side, ".gomsoonignore"), rule[".gomsoonignore"]!);
    };

    const made = await branchFromSide(side);
    expect(onGit.run).toBeUndefined();
    await withheld(made.workspace.id);
  });
});

describe("a new tree withheld for a rule in the shared folder of its source", () => {
  let side: string;
  let kept: string;
  let made: { id: string; cwd: string };
  const open = async () => { await workspaces.createWorkspace({ cwd: made.cwd }); };
  const withheld = async () => {
    await expect(listAllowed(member, made.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await stateOf(made.id)).toEqual([]);
  };

  beforeEach(async () => {
    side = join(root, "side");
    kept = join(side, "src-was");
    git(repo, "worktree", "add", "-q", "-b", "side", side);
    await write(side, { "src/notes.txt": "kept back\n" });
    git(side, "add", "-A");
    git(side, "commit", "-q", "-m", "notes");
    await write(side, { "src/.gomsoonignore": "notes.txt\n" });
    await shareFolder("src");
    await workspaces.createWorkspace({ cwd: side });
    made = (await service.create(side, { branch: { kind: "new", name: "topic", base: "side" } })).workspace;
    await withheld();
  });

  const source = () => join(side, "src");
  const moveAway = () => renameSync(source(), kept);

  it.each([
    ["renamed", () => {}],
    ["replaced by another folder", () => mkdirSync(source())],
    ["replaced by a link", () => symlinkSync(join(repo, "src"), source())],
  ])("stays withheld once that folder is %s, and is checked again when it is back", async (_how, put) => {
    moveAway();
    put();
    await open();
    await withheld();
    await restart();
    await open();
    await withheld();

    rmSync(source(), { recursive: true, force: true });
    renameSync(kept, source());
    await open();
    await withheld();
    await rm(join(source(), ".gomsoonignore"));
    await open();
    expect(await listAllowed(member, made.id)).toEqual(["app.ts", "notes.txt"]);
  });

  it("stays withheld when that folder is replaced while it is being checked", async () => {
    await rm(join(source(), ".gomsoonignore"));
    let looked = false;
    onGit.run = (args, cwd) => {
      if (!args.includes("ls-files")) return;
      looked ||= cwd === source();
      if (!looked || !cwd.startsWith(join(home, "worktrees") + "/")) return;
      onGit.run = undefined;
      moveAway();
      mkdirSync(source());
    };

    await open();
    expect(onGit.run).toBeUndefined();
    await withheld();
  });
});

describe("a new tree from a tree whose shared folder is not the one that was approved", () => {
  let side: string;
  const source = () => join(side, "src");
  const kept = () => join(side, "src-was");

  beforeEach(async () => {
    side = join(root, "side");
    git(repo, "worktree", "add", "-q", "-b", "side", side);
    await write(side, { "src/notes.txt": "kept back\n" });
    git(side, "add", "-A");
    git(side, "commit", "-q", "-m", "notes");
    await write(side, { "src/.gomsoonignore": "notes.txt\n" });
    await shareFolder("src");
    const tree = (await workspaces.createWorkspace({ cwd: side })).workspace.id;
    expect(await stateOf(tree)).toEqual(["active"]);
  });

  const create = async (checkout: string) =>
    service.create(checkout, { branch: { kind: "new", name: "topic", base: "side" } });
  const open = async (cwd: string) => { await workspaces.createWorkspace({ cwd }); };

  const changes = [
    ["renamed", () => {}],
    ["replaced by another folder", () => mkdirSync(source())],
    ["replaced by a link", () => symlinkSync(join(repo, "src"), source())],
  ] as const;
  const cases = changes.flatMap(([how, put]) => [
    ["the source", how, put, () => side] as const,
    ["only the base", how, put, () => repo] as const,
  ]);

  it.each(cases)("is withheld when it is %s and that folder was %s", async (_as, _how, put, checkout) => {
    renameSync(source(), kept());
    put();
    const made = await create(checkout());
    const { id, cwd } = made.workspace;
    const withheld = async () => {
      await expect(listAllowed(member, id)).rejects.toMatchObject({ code: "not_found" });
      expect(await stateOf(id)).toEqual([]);
    };

    expect(made.warnings).toContain(
      "The team was not given this worktree: it could not be checked against the shared project");
    await withheld();
    await open(cwd);
    await withheld();

    // With the approved folder back, its rules are read again.
    rmSync(source(), { recursive: true, force: true });
    renameSync(kept(), source());
    await open(cwd);
    await withheld();
    await rm(join(source(), ".gomsoonignore"));
    await open(cwd);
    expect(await listAllowed(member, id)).toEqual(["app.ts", "notes.txt"]);
  });

  it("is given to the team while that folder is the approved one and keeps nothing back", async () => {
    await rm(join(source(), ".gomsoonignore"));
    const made = await create(side);

    expect(await listAllowed(member, made.workspace.id)).toEqual(["app.ts", "notes.txt"]);
  });
});

describe("a checkout already open at its top when a folder of the repository is shared", () => {
  let side: string;
  const open = async (cwd: string) => (await workspaces.createWorkspace({ cwd })).workspace.id;
  const outside = () => {
    side = join(root, "side");
    git(repo, "worktree", "add", "-q", "-b", "side", side);
  };
  const sharedTrees = async () => (await sharing.preview(project)).trees.map((tree) => [tree.tree, tree.chats]);

  it("is shared for that folder alone, also after a restart", async () => {
    outside();
    const top = await open(side);
    await shareFolder("src");

    expect(await listAllowed(member, top)).toEqual(["app.ts"]);
    expect(await stateOf(top)).toEqual(["active"]);
    await restart();
    expect(await listAllowed(member, top)).toEqual(["app.ts"]);
  });

  it("brings only the chats of that folder", async () => {
    outside();
    const top = await open(side);
    chats.push({ id: "c-top", cwd: side, archived: false }, { id: "c-src", cwd: join(side, "src"), archived: false });
    project = await open(join(repo, "src"));

    expect(await sharedTrees()).toEqual([[project, 0], [top, 1]]);
  });

  it("goes by the workspace of the folder itself where there is one", async () => {
    outside();
    await open(side);
    const exact = await open(join(side, "src"));
    project = await open(join(repo, "src"));

    expect(await sharedTrees()).toEqual([[project, 0], [exact, 0]]);
  });

  it("is left out when the folder there is a link", async () => {
    outside();
    await open(side);
    await rm(join(side, "src"), { recursive: true });
    await symlink(join(repo, "src"), join(side, "src"));
    project = await open(join(repo, "src"));

    expect(await sharedTrees()).toEqual([[project, 0]]);
  });
});

describe("which folders stay open", () => {
  const outside = (name: string) => {
    const folder = join(root, name);
    git(repo, "worktree", "add", "-q", "-b", name, folder);
    return folder;
  };
  const open = async (cwd: string) => (await workspaces.createWorkspace({ cwd })).workspace.id;
  const closed = async (tree: string) => {
    await expect(listAllowed(member, tree)).rejects.toMatchObject({ code: "not_found" });
    await expect(createTree(member, tree)).rejects.toMatchObject({ code: "not_found" });
    expect(await stateOf(tree)).toEqual([]);
  };

  it("opens a worktree made outside only once it has been opened in the app", async () => {
    await shareFolder();
    const side = outside("side");
    const unchecked = await workspaces.addWorktreeWorkspace({
      id: "ws-unchecked", name: "side", cwd: side, worktree: undefined,
    });
    await closed(unchecked.id);

    expect(await open(side)).toBe(unchecked.id);
    expect(await listAllowed(member, unchecked.id)).toContain("src/app.ts");
    expect(await stateOf(unchecked.id)).toEqual(["active"]);
    await restart();
    expect(await listAllowed(member, unchecked.id)).toContain("src/app.ts");
  });

  it("does not open a withheld worktree by its ID, until it passes the check", async () => {
    await write(repo, { ".gomsoonignore": "README.md\n" });
    await shareFolder();
    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });
    const tree = made.workspace.id;
    await closed(tree);
    expect(await open(made.workspace.cwd)).toBe(tree);
    await closed(tree);

    await rm(join(repo, ".gomsoonignore"));
    await open(made.workspace.cwd);
    expect(await listAllowed(member, tree)).toContain("README.md");
    expect(await stateOf(tree)).toEqual(["active"]);
  });

  it("opens the shared folder alone of a worktree opened at its top", async () => {
    await shareFolder("src");
    const tree = await open(outside("side"));

    expect(await listAllowed(member, tree)).toEqual(["app.ts"]);
    expect(await stateOf(tree)).toEqual(["active"]);
  });

  it("opens an existing checkout that was picked for a new worktree", async () => {
    await shareFolder();
    outside("side");
    const made = await service.create(repo, { branch: { kind: "existing", name: "side" } });

    expect(made.created).toBe(false);
    expect(await listAllowed(member, made.workspace.id)).toContain("src/app.ts");
  });

  it("keeps a replaced tree closed, also when it is opened again", async () => {
    await shareFolder();
    const made = await createTree(member, project);
    const folder = workspaceOf(made).cwd;
    const branch = git(folder, "branch", "--show-current").trim();
    git(repo, "worktree", "remove", folder);
    git(repo, "worktree", "add", "-q", folder, branch);

    expect(await open(folder)).toBe(made);
    await expect(listAllowed(member, made)).rejects.toMatchObject({ code: "not_found" });
    await expect(createTree(member, made)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("files listed for a new worktree", () => {
  const listed = "cache/data.local";

  beforeEach(async () => {
    await write(repo, { ".worktreeinclude": "cache/*.local\n" });
    commitAll("include");
    await write(repo, { [listed]: "for the team\n" });
  });

  const shareAndGrant = async () => {
    await shareFolder();
    await grantFile(owner, { op: "grant", tree: project, path: listed, policy: 0 });
  };

  it("does not follow a folder swapped for a link while they are copied", async () => {
    const elsewhere = join(root, "elsewhere");
    await write(elsewhere, { "data.local": "PRIVATE\n" });
    await shareAndGrant();
    afterListing.run = () => {
      renameSync(join(repo, "cache"), join(repo, "cache-was"));
      symlinkSync(elsewhere, join(repo, "cache"));
    };

    const made = workspaceOf(await createTree(member, project));
    expect(afterListing.run).toBeUndefined();
    expect(existsSync(join(made.cwd, listed))).toBe(false);
  });

  it("leaves out a file that a rule keeps back while it is being copied", async () => {
    await shareAndGrant();
    afterListing.run = () => writeFileSync(join(repo, ".gomsoonignore"), "cache/\n");

    const made = workspaceOf(await createTree(member, project));
    expect(afterListing.run).toBeUndefined();
    expect(existsSync(join(made.cwd, listed))).toBe(false);
  });

  it("is refused when a rule starts to keep back a committed file while they are copied", async () => {
    await shareAndGrant();
    const before = now();
    afterListing.run = () => writeFileSync(join(repo, ".gomsoonignore"), "README.md\n");

    await expect(createTree(member, project)).rejects.toMatchObject({ code: "not_allowed" });
    await expectNothingMade(before);
  });

  /** A listed file that only an uncommitted rule of the tree it is in ignores. */
  async function ignoredHereAlone() {
    const file = "cache/kept.secret";
    await write(repo, { ".worktreeinclude": "cache/*.local\ncache/*.secret\n" });
    commitAll("more");
    await write(repo, { ".gitignore": "*.local\n.env\n*.secret\n", [file]: "approved here\n" });
    await shareFolder();
    await grantFile(owner, { op: "grant", tree: project, path: file, policy: 0 });
    return file;
  }

  it("are left out of a member's tree that would not keep them ignored", async () => {
    const file = await ignoredHereAlone();
    expect(await listAllowed(member, project)).toContain(file);

    const tree = await createTree(member, project);
    expect(existsSync(join(workspaceOf(tree).cwd, file))).toBe(false);
    expect(await listAllowed(member, tree)).not.toContain(file);
  });

  it("are left out of the owner's new worktree with a warning when it would not keep them ignored", async () => {
    const file = await ignoredHereAlone();

    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });
    expect(existsSync(join(made.workspace.cwd, file))).toBe(false);
    expect(made.warnings).toContain(`${file} was not copied: the new worktree would not keep it ignored`);
    expect(await listAllowed(member, made.workspace.id)).not.toContain(file);
  });

  it("are settled before the owner's new worktree is listed for anyone", async () => {
    await shareAndGrant();
    const before = workspaces.allWorkspaces().length;
    let listedThen: number | undefined;
    beforeRead.run = (path) => {
      if (path === listed) listedThen = workspaces.allWorkspaces().length;
    };

    await service.create(repo, { branch: { kind: "new", name: "topic" } });
    expect(listedThen).toBe(before);
  });

  it("do not keep a worktree whose workspace could not be saved", async () => {
    await shareAndGrant();
    const before = now();
    vi.spyOn(workspaces, "addWorktreeWorkspace").mockRejectedValueOnce(new Error("disk full"));

    await expect(service.create(repo, { branch: { kind: "new", name: "topic" } })).rejects.toThrow("disk full");
    await expectNothingMade(before);
  });

  it("never take the place of a file made while they are copied", async () => {
    await shareAndGrant();
    let written = "";
    beforeRead.run = (path) => {
      if (path !== listed) return;
      beforeRead.run = undefined;
      const folders = git(repo, "worktree", "list", "--porcelain").match(/^worktree .*$/gm)!;
      written = join(folders.map((line) => line.slice(9)).find((folder) => folder !== repo)!, listed);
      writeFileSync(written, "the host's own\n");
    };

    const made = workspaceOf(await createTree(member, project));
    expect(written).toBe(join(made.cwd, listed));
    expect(await readFile(written, "utf8")).toBe("the host's own\n");
  });

  it.each([
    ["changed", (path: string) => writeFileSync(path, "the host's own\n")],
    ["replaced", (path: string) => {
      rmSync(path);
      writeFileSync(path, "the host's own\n");
    }],
  ])("are not removed once %s by someone else, when the tree is taken back", async (_how, take) => {
    await shareAndGrant();
    let copy = "";
    interrupt = (cwd) => {
      copy = join(cwd, listed);
      take(copy);
      throw new Error("interrupted");
    };

    await expect(createTree(member, project)).rejects.toMatchObject({ code: "failed" });
    expect(await readFile(copy, "utf8")).toBe("the host's own\n");
  });

  it("go into the owner's own new worktree as far as the team reads them", async () => {
    await write(repo, { "cache/other.local": "the owner's alone\n" });
    await shareAndGrant();

    const made = await service.create(repo, { branch: { kind: "new", name: "topic" } });
    expect(await readFile(join(made.workspace.cwd, listed), "utf8")).toBe("for the team\n");
    expect(existsSync(join(made.workspace.cwd, "cache/other.local"))).toBe(false);
    expect(made.warnings).toEqual(["Files listed in .worktreeinclude were not copied: this project is shared"]);
    expect(await stateOf(made.workspace.id)).toEqual(["active"]);
  });
});

/** A commit that git can record but that cannot be checked out. */
function commitThatCannotBeCheckedOut() {
  const blob = git(repo, "rev-parse", "HEAD:README.md").trim();
  const entries = git(repo, "ls-tree", "HEAD") + `100644 blob ${blob}\t${"x".repeat(300)}\n`;
  const tree = execFileSync("git", ["mktree"], { cwd: repo, input: entries, encoding: "utf8" }).trim();
  git(repo, "update-ref", "refs/heads/main", git(repo, "commit-tree", tree, "-p", "HEAD", "-m", "long").trim());
}

describe("a creation that was cut short", () => {
  const request = (): Extract<TeamRequest, { action: "createTree" }> =>
    ({ version: 1, share, request: "req-tree", action: "createTree", body: { name: "Fix", from: project } });

  it("takes back a checkout that could not be filled", async () => {
    await shareFolder();
    const good = git(repo, "rev-parse", "main").trim();
    commitThatCannotBeCheckedOut();
    const before = now();

    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    await expectNothingMade(before);
    git(repo, "update-ref", "refs/heads/main", good);
    const tree = await createTree(member, project, request());
    expect(await listAllowed(member, tree)).toContain("src/app.ts");
  });

  it("keeps the request while its checkout cannot be removed, and makes no second one", async () => {
    await shareFolder();
    let folder = "";
    interrupt = (cwd) => {
      folder = cwd;
      git(repo, "worktree", "lock", cwd);
      throw new Error("interrupted");
    };
    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    interrupt = undefined;
    const left = now();
    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);

    git(repo, "worktree", "unlock", folder);
    await restart();
    const tree = await createTree(member, project, request());
    expect(workspaceOf(tree).name).toBe("Fix");
    expect([worktrees(), branches().length]).toEqual([2, 2]);
    expect(await stateOf(tree)).toEqual(["active"]);
  });

  it("keeps an ignored file that someone else put in a checkout it cannot hand out", async () => {
    await shareFolder();
    let file = "";
    interrupt = (cwd) => {
      file = join(cwd, "own.local");
      writeFileSync(file, "the host's own\n");
      throw new Error("interrupted");
    };
    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    interrupt = undefined;
    const left = now();
    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    expect(await readFile(file, "utf8")).toBe("the host's own\n");
    expect(now()).toEqual(left);

    await rm(file);
    expect(await createTree(member, project, request())).toMatch(/^ws-/);
    expect([worktrees(), branches().length]).toEqual([2, 2]);
  });

  it.each([
    ["an unmarked worktree", () => {}],
    ["its branch alone", (folder: string) => { git(repo, "worktree", "remove", folder); }],
    ["a worktree on a branch given another name", (folder: string) => { git(folder, "branch", "-m", "renamed"); }],
  ])("makes no second one while %s is left of an attempt", async (_left, leave) => {
    await shareFolder();
    const tree = await createTree(member, project, request());
    const folder = workspaceOf(tree).cwd;
    const branch = git(folder, "branch", "--show-current").trim();
    // As if the daemon had stopped between git's making it and the note saying whose it is.
    await shutdown();
    const file = join(home, "workspaces.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { id: string }[];
    await writeFile(file, JSON.stringify(saved.filter((workspace) => workspace.id !== tree)));
    await rm(join(git(folder, "rev-parse", "--absolute-git-dir").trim(), "gomsoon-worktree.json"));
    leave(folder);
    await boot();
    const left = now();

    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    await expect(createTree(member, project, request())).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);

    // Once a person has cleared it away, the request can be carried out.
    if (existsSync(folder)) git(repo, "worktree", "remove", folder);
    for (const name of [branch, "renamed"]) {
      if (branches().includes(name)) git(repo, "branch", "-D", name);
    }
    expect(await createTree(member, project, request())).toBe(tree);
    expect(worktrees()).toBe(2);
  });

  /** As if the daemon had stopped with the worktree made and its workspace not yet saved. */
  async function stoppedBeforeSaving() {
    await shareFolder();
    const tree = await createTree(member, project, request());
    const folder = workspaceOf(tree).cwd;
    await shutdown();
    const file = join(home, "workspaces.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { id: string }[];
    await writeFile(file, JSON.stringify(saved.filter((workspace) => workspace.id !== tree)));
    await boot();
    return { tree, folder, gitDir: git(folder, "rev-parse", "--absolute-git-dir").trim() };
  }
  const retry = () => createTree(member, project, request());
  const open = async (cwd: string) => { await workspaces.createWorkspace({ cwd }); };
  const commit = (folder: string) => git(folder, "commit", "-q", "--allow-empty", "-m", "own");
  const head = (folder: string) => git(folder, "rev-parse", "HEAD").trim();

  it.each([
    ["been opened in the app", open],
    ["had a folder of it opened", (folder: string) => open(join(folder, "src"))],
    ["been committed to", commit],
    ["been committed to on a detached HEAD", (folder: string) => {
      git(folder, "checkout", "-q", "--detach");
      commit(folder);
    }],
    ["had a commit reset away", (folder: string) => {
      commit(folder);
      git(folder, "reset", "-q", "--hard", "HEAD~1");
    }],
    ["been switched to another branch", (folder: string) => { git(folder, "switch", "-q", "-c", "other"); }],
  ])("keeps a leftover that has since %s", async (_since, use) => {
    const { folder } = await stoppedBeforeSaving();
    await use(folder);
    const [left, at] = [now(), head(folder)];

    await expect(retry()).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);
    expect(head(folder)).toBe(at);
  });

  it("keeps the commits that only the leftover itself names", async () => {
    const { tree, folder } = await stoppedBeforeSaving();
    const loose = git(folder, "commit-tree", "HEAD^{tree}", "-m", "loose").trim();
    git(folder, "update-ref", "refs/worktree/saved", loose);

    expect(await retry()).toBe(tree);
    expect(git(repo, "for-each-ref", "--format=%(objectname)", "refs/gomsoon/kept").trim()).toBe(loose);
  });

  it("keeps a leftover whose whole content was staged for removal", async () => {
    const { folder, gitDir } = await stoppedBeforeSaving();
    git(folder, "rm", "-r", "-q", ".");
    const index = await readFile(join(gitDir, "index"));
    const left = now();

    await expect(retry()).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);
    expect((await readFile(join(gitDir, "index"))).equals(index)).toBe(true);
  });

  it("keeps a filled leftover whose index is gone", async () => {
    const { folder, gitDir } = await stoppedBeforeSaving();
    await rm(join(gitDir, "index"));
    const left = now();

    await expect(retry()).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);
    expect(existsSync(join(folder, "src/app.ts"))).toBe(true);
    expect(existsSync(join(gitDir, "index"))).toBe(false);
  });

  /** A leftover that was never filled: git could not write it, nor was it taken back. */
  async function neverFilled() {
    await shareFolder();
    let folder = "";
    let gitDir = "";
    onGit.run = (args, cwd) => {
      if (!args.includes("reset")) return;
      onGit.run = undefined;
      folder = cwd;
      gitDir = git(cwd, "rev-parse", "--absolute-git-dir").trim();
      writeFileSync(join(gitDir, "index.lock"), "");
    };
    await expect(retry()).rejects.toMatchObject({ code: "failed" });
    expect(existsSync(folder)).toBe(true);
    expect(existsSync(join(gitDir, "index"))).toBe(false);
    return { folder, gitDir };
  }

  it("takes back a checkout that was never filled and holds nothing, on a repeat", async () => {
    const { gitDir } = await neverFilled();
    await rm(join(gitDir, "index.lock"));

    expect(await retry()).toMatch(/^ws-/);
    expect([worktrees(), branches().length]).toEqual([2, 2]);
  });

  it.each([
    ["holds a file of someone's", async (folder: string, gitDir: string) => {
      await rm(join(gitDir, "index.lock"));
      await writeFile(join(folder, "own.txt"), "the host's own\n");
    }],
    ["may still be written by git", async () => {}],
  ])("keeps a checkout that was never filled and %s", async (_how, leave) => {
    const { folder, gitDir } = await neverFilled();
    await leave(folder, gitDir);
    const left = now();

    await expect(retry()).rejects.toMatchObject({ code: "failed" });
    expect(now()).toEqual(left);
    expect(existsSync(join(gitDir, "index"))).toBe(false);
  });

  it("returns no ID of a workspace that the daemon stopped before saving", async () => {
    await shareFolder();
    const tree = await createTree(member, project, request());
    await shutdown();
    const file = join(home, "workspaces.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { id: string }[];
    await writeFile(file, JSON.stringify(saved.filter((workspace) => workspace.id !== tree)));
    await boot();

    expect(await createTree(member, project, request())).toBe(tree);
    expect(workspaceOf(tree).name).toBe("Fix");
    expect([worktrees(), branches().length]).toEqual([2, 2]);
    expect(await listAllowed(member, tree)).toContain("src/app.ts");
  });
});

describe("removing a tree of a shared project", () => {
  it("waits for running and held work, and keeps the commits and the chats", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    const folder = workspaceOf(tree).cwd;
    const branch = git(folder, "branch", "--show-current").trim();
    await write(folder, { "kept.txt": "committed by the owner\n" });
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "kept");
    const commit = git(folder, "rev-parse", "HEAD").trim();

    const job = await begin(member, tree, (work) => write(work, { "src/app.ts": "from the run\n" }));
    const refused = () => expect(service.archive(tree, { force: true })).rejects
      .toMatchObject({ statusCode: 409 });
    await refused();
    await expect(service.archive(tree, { byAgent: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(existsSync(folder)).toBe(true);

    // A change made on the host meanwhile holds the run's work.
    await write(folder, { "src/app.ts": "changed on the host\n" });
    await job.finish();
    await vi.waitUntil(() => transact(share, (state) =>
      state.runs!.some((run) => run.id === job.run && run.held === "conflict")), 6_000);
    await refused();
    expect(existsSync(folder)).toBe(true);
    expect(workspaces.getWorkspace(tree)!.archivedAt).toBeUndefined();

    await accept(owner, {
      version: 1, share, request: "req-drop", action: "resolve",
      body: { tree, change: job.run, revision: await revisionOf(job.run), resolution: "discard" },
    });
    expect(await service.archive(tree, { force: true })).toMatchObject({
      status: "archived", removedFolder: true,
    });
    expect(existsSync(folder)).toBe(false);
    expect(git(repo, "rev-parse", branch).trim()).toBe(commit);
    const told = await history(member, 0);
    expect(JSON.stringify(told)).toContain(job.run);
    expect((await stateOf(tree)).at(-1)).toBe("removed");
    await expect(listAllowed(member, tree)).rejects.toMatchObject({ code: "not_found" });
    expect(JSON.stringify(told)).not.toContain("PRIVATE");
  });

  it("is refused for a folder of the repository that was shared, with work in it", async () => {
    await shareFolder("src");
    const tree = await createTree(member, project);
    const job = await begin(member, tree, async () => {});

    await expect(service.archive(tree, { force: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(existsSync(workspaceOf(tree).cwd)).toBe(true);
    await job.finish();
    expect(await service.archive(tree, { force: true })).toMatchObject({ status: "archived" });
  });

  it("is refused while a new tree is being made from it", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    let release = () => {};
    listing = new Promise<void>((resolve) => { release = resolve; });
    unfinished.add(release);
    const making = createTree(member, tree);
    await vi.waitUntil(() => worktrees() === 3, 6_000);

    await expect(service.archive(tree, { force: true })).rejects.toMatchObject({ statusCode: 409 });
    release();
    await expect(making).resolves.toMatch(/^ws-/);
  });

  async function personalTree() {
    const other = join(root, "other");
    await write(other, { "a.txt": "a\n" });
    git(other, "init", "-q", "-b", "main");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "other");
    return (await service.create(other, { branch: { kind: "new", name: "own" } })).workspace.id;
  }

  it("is not stopped by the damaged record of a share that has nothing to do with it", async () => {
    await shareFolder();
    const shared = await createTree(member, project);
    const own = await personalTree();
    await shutdown();
    await writeFile(join(home, "team", `${share}.json`), "damaged");
    await boot();

    expect(await service.archive(own, { force: true })).toMatchObject({ status: "archived" });
    await expect(service.archive(shared, { force: true })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("is refused when it cannot be told which folders are shared", async () => {
    await shareFolder();
    const own = await personalTree();
    await shutdown();
    await writeFile(join(home, "team-shares.json"), "damaged");
    await boot();

    await expect(service.archive(own, { force: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(existsSync(workspaceOf(own).cwd)).toBe(true);
  });

  it("keeps held work also after the share has ended", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    const folder = workspaceOf(tree).cwd;
    const job = await begin(member, tree, (work) => write(work, { "src/app.ts": "from the run\n" }));
    await write(folder, { "src/app.ts": "changed on the host\n" });
    await job.finish();
    await vi.waitUntil(() => transact(share, (state) =>
      state.runs!.some((run) => run.id === job.run && run.held === "conflict")), 6_000);
    await endShare(owner);

    await expect(service.archive(tree, { force: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(existsSync(folder)).toBe(true);
  });

  it("starts no new tree from a folder while it is being removed", async () => {
    await shareFolder();
    const tree = await createTree(member, project);
    const before = now();
    const release = removing.hold(workspaceOf(tree).cwd);

    await expect(createTree(member, tree)).rejects.toMatchObject({ code: "unavailable" });
    release();
    await expectNothingMade(before);
  });
});

describe("in the daemon", () => {
  it("gives the team the trees made by a member and in the app, and runs nothing for them", async () => {
    await shutdown();
    const signals = refuseSignals();
    const daemon = await startDaemon({
      homeDir: join(root, "daemon"),
      autoDiscoverDefaultAccounts: false,
      notificationSender: { send: async () => ({ sent: true }) },
      accountRoots: { homeDir: join(root, "userhome") },
      scannerRoots: {
        claudeDir: join(root, "claude"), codexDir: join(root, "codex"), geminiDir: join(root, "gemini"),
      },
      config: { port: 0 },
    });
    try {
      const api = async (path: string, body: unknown) => {
        const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as any };
      };
      await write(repo, { "gomsoon.json": JSON.stringify({ worktree: { setup: "touch ready" } }) });
      commitAll("setup");
      const shared = (await api("/api/workspaces", { cwd: repo })).body.workspace.id as string;
      const preview = await daemon.previewShare(shared);
      share = await daemon.startShare(shared, preview.preview);
      owner = (await actorFor(share, "host"))!;

      const asked = await createTree(owner, shared);
      const made = await api(`/api/workspaces/${shared}/worktrees`, { branch: { kind: "new" } });
      expect(made.status).toBe(201);
      expect(made.body.setup.status).toBe("needs_approval");
      expect((await treeStates()).map((state) => [state.tree, state.state])).toEqual(
        [[shared, "active"], [asked, "active"], [made.body.workspace.id, "active"]],
      );
      expect(existsSync(join(made.body.workspace.cwd, "ready"))).toBe(false);

      const side = join(root, "side");
      git(repo, "worktree", "add", "-q", "-b", "side", side);
      const opened = (await api("/api/workspaces", { cwd: side })).body.workspace.id as string;
      expect((await treeStates()).filter((state) => state.tree === opened).map((s) => s.state)).toEqual(["active"]);
      expect(await listAllowed(owner, opened)).toContain("src/app.ts");
    } finally {
      await daemon.close();
      expect(signals).not.toHaveBeenCalled();
      signals.mockRestore();
      await boot();
    }
  }, 30_000);
});

/** The version of a held change, as its requester or the owner is shown it. */
const revisionOf = (run: string) =>
  transact(share, (state) => state.publications.find((entry) => entry.run === run)?.revision ?? 0);
