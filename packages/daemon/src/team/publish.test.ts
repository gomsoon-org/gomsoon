/**
 * A finished run's changes going into the project, and what a daemon that dies
 * on the way leaves behind. Sharing, membership, the journal, history, copies,
 * git and the coordinator are the real ones, on folders made here, and so is the
 * publication the daemon installs. Only the VM and the provider inside it are
 * stand-ins.
 *
 * A death is a copy of the disk taken at one step of the file system and put
 * back before the daemon is opened again. Nothing is done to any process.
 */
import { setRunAccess } from "./ai-fixture.test-support.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  appendFile, chmod, cp, link, lstat, mkdir, mkdtemp, open as openFile, readdir, readFile, readlink, realpath, rename,
  rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { TeamEventSchema, type Actor, type TeamRequest } from "@gomsoon/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publicationQueue } from "./conflicts.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { reading } from "./files.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import type { Guest } from "./guest.js";
import { history } from "./history.js";
import { listAllowed, previewFiles } from "./ignore.js";
import { transact } from "./journal.js";
import { ProviderRunError } from "./provider.js";
import { publish } from "./publish.js";
import { readable, recover } from "./recovery.js";
import { actorFor, removeMember } from "./roster.js";
import { createSharing, type Sharing, type SharingHost } from "./share.js";
import { relatedVersion, snapshot, releaseSnapshot } from "./snapshot.js";
import { accept } from "./turns.js";

/**
 * Faults and hooks in the daemon's use of the file system. `rename` also stands
 * for a link or a symlink, which put a name in place just the same.
 */
const disk = vi.hoisted(() => ({
  before: undefined as undefined | ((op: "rename" | "unlink", from: string, to: string) => Promise<void>),
  after: undefined as undefined | ((op: "rename" | "unlink", from: string, to: string) => Promise<void>),
  /** May change what a look at a path found, or refuse it. */
  looked: undefined as undefined | ((path: string, found: { nlink: number | bigint }) => void),
  /** May refuse the sync of a file or folder. */
  syncing: undefined as undefined | ((path: string) => void),
  /** May refuse the reading of a file. */
  reading: undefined as undefined | ((path: string) => void),
  /** As on a volume that has no hard links. */
  unlinkable: false,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const placing = async (from: string, to: string, work: () => Promise<void>) => {
    await disk.before?.("rename", from, to);
    await work();
    await disk.after?.("rename", from, to);
  };
  return {
    ...real,
    rename: (from: string, to: string) => placing(from, to, () => real.rename(from, to)),
    link: async (from: string, to: string) => {
      if (disk.unlinkable) throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
      await placing(from, to, () => real.link(from, to));
    },
    symlink: (from: string, to: string) => placing(from, to, () => real.symlink(from, to)),
    unlink: async (path: string) => {
      await disk.before?.("unlink", path, path);
      await real.unlink(path);
      await disk.after?.("unlink", path, path);
    },
    lstat: async (path: string, options?: { bigint?: boolean }) => {
      const found = await real.lstat(path, options);
      disk.looked?.(String(path), found);
      return found;
    },
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      disk.reading?.(String(args[0]));
      return real.readFile(...args);
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      const realSync = handle.sync.bind(handle);
      // Skip physical fsync on throwaway temp dirs while keeping disk.syncing hooks and closed-fd errors.
      handle.sync = async () => {
        disk.syncing?.(String(args[0]));
        if (handle.fd < 0) await realSync();
      };
      return handle;
    },
  };
});

const NOW = "2026-01-01T00:00:00.000Z";

const scripts = new Map<string, (work: string) => Promise<void>>();
const temporary: string[] = [];
let sharing: Sharing | undefined;
let home: string;
let repo: string;
/** A second worktree of the project, its own tree. */
let second: string;
let share: string;
let owner: Actor;
let member: Actor;
let other: Actor;
let requests = 0;
/** Lets every job still going end, so that a failed test cannot hold up the next. */
const unfinished = new Set<() => void>();
/** Worktrees a test has added to the project since it was shared. */
const added: { id: string; name: string; cwd: string; createdAt: string; updatedAt: string }[] = [];

async function folder(label: string) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "team-publish-" + label + "-")));
  temporary.push(path);
  return path;
}

async function write(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync(
  "git", ["-c", "user.name=Dev", "-c", "user.email=dev@localhost", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, stdio: "pipe", encoding: "utf8" },
);

const five = (first = "one", last = "five") => [first, "two", "three", "four", last, ""].join("\n");

async function openGuest() {
  const work = await folder("vm");
  const sources: string[] = [];
  return {
    work,
    stage: async (root: string) => {
      sources.push(root);
      await cp(root, work, { recursive: true, verbatimSymlinks: true });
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

/** `deaf`: completions are told to nobody, as when the daemon misses the nudge. */
async function open({ deaf = false } = {}) {
  const host: SharingHost = {
    homeDir: home,
    workspaces: {
      allWorkspaces: () => [
        { id: "ws-1", name: "repo", cwd: repo, createdAt: NOW, updatedAt: NOW },
        { id: "ws-2", name: "second", cwd: second, createdAt: NOW, updatedAt: NOW },
        ...added,
      ],
      settled: async () => {},
    },
    chats: {
      list: () => [], read: async () => null, isBusy: () => false, isArchived: () => false,
      waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
    },
    automations: async () => [],
    setups: () => [],
    ...(deaf ? { publish: async () => {} } : {}),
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
  };
  sharing = createSharing(host);
  await sharing.open();
}

async function admit(device: string, name: string) {
  const link = await createInvite(owner);
  await enroll(share, link.invite, device, name, link.secret);
  await approveInvite(owner, link.invite, device);
  return setRunAccess(owner, (await actorFor(share, device))!);
}

async function close() {
  await sharing?.close();
  sharing = undefined;
}

async function reopen(options?: { deaf?: boolean }) {
  await close();
  await open(options);
}

let templateRoot: string;
let templateRepo: string;
let templateSecond: string;

beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  try {
    templateRoot = await realpath(await mkdtemp(join(tmpdir(), "team-publish-template-")));
    templateRepo = join(templateRoot, "repo");
    templateSecond = join(templateRoot, "second");
    await write(templateRepo, { "src/app.ts": five(), "notes.txt": "notes\n", ".env": "SECRET=1\n" });
    git(templateRepo, "init", "-q");
    git(templateRepo, "add", "--", "src", "notes.txt");
    git(templateRepo, "commit", "-q", "-m", "start");
    git(templateRepo, "worktree", "add", "-q", "-b", "second", templateSecond);
  } finally {
    vi.unstubAllEnvs();
  }
});

afterAll(async () => {
  if (templateRoot) await rm(templateRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", await folder("config"));
  home = await folder("home");
  repo = await folder("repo");
  second = join(await folder("trees"), "second");
  await cp(templateRepo, repo, { recursive: true });
  await cp(templateSecond, second, { recursive: true });
  await writeFile(join(second, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "second")}\n`);
  await writeFile(join(repo, ".git", "worktrees", "second", "gitdir"), `${join(second, ".git")}\n`);
  await shareProject();
});

/** Shares the project as it now is, with its two members. */
async function shareProject() {
  await open();
  const preview = await sharing!.preview("ws-1");
  share = await sharing!.startShare("ws-1", preview.preview);
  owner = (await actorFor(share, "host"))!;
  member = await admit("device-b", "Sam");
  other = await admit("device-c", "Kim");
}

afterEach(async () => {
  disk.before = disk.after = disk.looked = disk.syncing = disk.reading = undefined;
  disk.unlinkable = false;
  added.length = 0;
  for (const finish of unfinished) finish();
  unfinished.clear();
  await close();
  scripts.clear();
  vi.unstubAllEnvs();
  while (temporary.length) await rm(temporary.pop()!, { recursive: true, force: true });
});

const record = () => transact(share, (state) => structuredClone(state));
const runOf = async (id: string) => (await record()).runs!.find((run) => run.id === id)!;
const entryOf = async (id: string) => (await record()).publications.find((entry) => entry.run === id);
/** How long a publication is waited for. */
const patience = 6_000;
const ended = (id: string) => vi.waitUntil(async () => (await runOf(id)).reported, patience);
/** The publication is over: recorded, its copies gone and nothing left being written. */
const applied = (id: string) => vi.waitUntil(async () => {
  const state = await record();
  return state.publications.some((entry) => entry.run === id && entry.state === "applied") &&
    !state.applications?.length && !state.untold?.length;
}, patience);
const held = (id: string) => vi.waitUntil(async () => {
  const state = await record();
  return state.publications.some((entry) => entry.run === id && entry.state === "held") &&
    !state.applications?.length && !state.untold?.length;
}, patience);
const fileEvents = async (id: string) => (await history(owner, 0)).flatMap((event) => {
  expect(TeamEventSchema.safeParse(event).success).toBe(true);
  return event.type === "file" && "run" in event.body && event.body.run === id ? [event.body] : [];
});

/** Asks for one change and leaves it going until `finish` is called. */
async function begin(actor: Actor, change: (work: string) => Promise<unknown>, tree = "ws-1") {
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
  return { run, finish: async () => { finish(); await ended(run); return run; } };
}
const done = async (actor: Actor, change: (work: string) => Promise<unknown>, tree?: string) =>
  (await begin(actor, change, tree)).finish();
const edit = (files: Record<string, string>) => (work: string) => write(work, files);

/** One deletion, one change and one new file in a new folder, written in that order. */
const change = async (work: string) => {
  await unlink(join(work, "notes.txt"));
  await write(work, { "src/app.ts": five("changed"), "src/new/added.ts": "added\n" });
};
const before = { "notes.txt": "notes\n", "src/app.ts": five(), ".env": "SECRET=1\n" };
const after = { "src/app.ts": five("changed"), "src/new/added.ts": "added\n", ".env": "SECRET=1\n" };

/** Every file and link of a tree but git's own. */
async function files(root: string, below = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(join(root, below), { withFileTypes: true })) {
    const path = below ? below + "/" + entry.name : entry.name;
    if (entry.name === ".git") continue;
    if (entry.isDirectory()) Object.assign(found, await files(root, path));
    else found[path] = entry.isFile() ? await readFile(join(root, path), "utf8") : "link";
  }
  return found;
}
const isThere = (path: string) => lstat(path).then(() => true, () => false);

/** Whether this step puts something in the project, or takes it out. */
const writes = (root: string, to: string) => to.startsWith(root + "/") && !basename(to).startsWith(".gomsoon-apply-");
/** The same for the change most tests make, whose one deletion may be a move out of the project. */
const changes = (from: string, to: string) => writes(repo, to) || from === join(repo, "notes.txt");
/** A step between the project's volume and another one. */
const crosses = (from: string, to: string) => from.startsWith(repo + "/") !== to.startsWith(repo + "/");

/** The phase the share's record on disk names, after a step that completed a save of it. */
async function phaseSaved(op: string, path: string): Promise<string | undefined> {
  if (op !== "unlink" || path !== join(home, "team", share + ".pending")) return undefined;
  const text = await readFile(join(home, "team", share + ".json"), "utf8");
  return JSON.parse(text.split("\n")[0]!).applications?.[0]?.phase;
}

async function freeze() {
  const at = await folder("frozen");
  const settled = (path: string) => !path.endsWith(".tmp") && basename(path) !== ".git";
  await cp(home, join(at, "home"), { recursive: true, verbatimSymlinks: true, filter: settled });
  await cp(repo, join(at, "repo"), { recursive: true, verbatimSymlinks: true, filter: settled });
  return at;
}

/** Puts a tree back without making folders anew where they still stand. */
async function putBack(from: string, to: string): Promise<void> {
  const wanted = new Map((await readdir(from, { withFileTypes: true })).map((entry) => [entry.name, entry]));
  for (const entry of await readdir(to, { withFileTypes: true })) {
    if (entry.name === ".git" || (entry.isDirectory() && wanted.get(entry.name)?.isDirectory())) continue;
    await rm(join(to, entry.name), { recursive: true, force: true });
  }
  for (const [name, entry] of wanted) {
    if (entry.isDirectory()) {
      await mkdir(join(to, name), { recursive: true });
      await putBack(join(from, name), join(to, name));
    } else await cp(join(from, name), join(to, name), { verbatimSymlinks: true });
  }
}

/** The disk as it was when `frozen` was taken. The daemon must be closed. */
async function thaw(frozen: string) {
  for (const name of await readdir(home)) await rm(join(home, name), { recursive: true, force: true });
  await cp(join(frozen, "home"), home, { recursive: true, verbatimSymlinks: true });
  await putBack(join(frozen, "repo"), repo);
}

type Point = (op: "rename" | "unlink", from: string, to: string) => Promise<boolean>;
const afterPhase = (phase: string): Point => async (op, from) => (await phaseSaved(op, from)) === phase;
const afterWrite = (count: number): Point => {
  let seen = 0;
  return async (_op, from, to) => changes(from, to) && ++seen === count;
};

/**
 * Runs `change` to the end, and then leaves the disk as it was right after the
 * step `point` names, with the daemon closed.
 */
async function dieAt(point: Point, when: "before" | "after" = "after", start = () => done(member, change)) {
  let frozen: string | undefined;
  disk[when] = async (op, from, to) => {
    if (frozen === undefined && (await point(op, from, to))) frozen = await freeze();
  };
  const run = await start();
  await applied(run);
  disk.before = disk.after = undefined;
  expect(frozen).toBeDefined();
  await close();
  await thaw(frozen!);
  return run;
}

/** The run is in the project exactly once, and nothing of the application is left. */
async function appliedOnce(run: string) {
  await applied(run);
  expect(await files(repo)).toEqual(after);
  expect((await fileEvents(run)).map((event) => event.state)).toEqual(["applied"]);
  expect(await entryOf(run)).toEqual({ run, state: "applied", revision: 1 });
  expect(publicationQueue(await record())).toEqual([]);
  expect((await runOf(run)).snapshot).toBeUndefined();
  expect(await readdir(join(home, "team-files"))).toEqual([]);
}

it("never shows a partially replaced folder", () => {
  expect(readable("writing")).toBe(false);
  expect(readable("blocked")).toBe(false);
  expect(readable("done")).toBe(true);
  expect(readable("prepared")).toBe(true);
});

describe("publishing a completed run", () => {
  it("puts its changes into the project and says so once", async () => {
    const run = await done(member, change);
    await appliedOnce(run);
    expect((await fileEvents(run))[0]).toEqual({
      of: "change", tree: "ws-1", change: run, run, revision: 1, state: "applied",
      files: [
        { path: "notes.txt", change: "deleted" }, { path: "src/app.ts", change: "modified" },
        { path: "src/new/added.ts", change: "added" },
      ],
    });
    expect(await files(second)).toEqual({ "src/app.ts": five(), "notes.txt": "notes\n" });
  });

  it("takes the runs of a tree in the order they finished, merging what is apart", async () => {
    const first = await begin(member, edit({ "src/app.ts": five("member") }));
    const last = await begin(other, edit({ "src/app.ts": five("one", "other") }));
    await last.finish();
    await first.finish();
    await applied(first.run);
    await applied(last.run);
    expect((await files(repo))["src/app.ts"]).toBe(five("member", "other"));
    const order = (await history(owner, 0)).flatMap((event) =>
      event.type === "file" && event.body.of === "change" && event.body.state === "applied" ? [event.body.run] : []);
    expect(order).toEqual([last.run, first.run]);
  });

  it("holds the later of two that meet, whole", async () => {
    const first = await begin(member, edit({ "src/app.ts": five("member") }));
    const last = await begin(other, edit({ "src/app.ts": five("other"), "notes.txt": "other\n" }));
    await first.finish();
    await applied(first.run);
    await last.finish();
    await held(last.run);
    expect(await files(repo)).toEqual({ ...before, "src/app.ts": five("member") });
    expect(await runOf(last.run)).toMatchObject({ held: "conflict" });
  });

  it("applies a held change once it is asked for again and is clear", async () => {
    const job = await begin(member, edit({ "notes.txt": "run\n" }));
    await write(repo, { "notes.txt": "mine\n" });
    const run = await job.finish();
    await held(run);
    await write(repo, { "notes.txt": "notes\n" });
    await accept(member, {
      version: 1, share, request: "req-" + ++requests, action: "resolve",
      body: { tree: "ws-1", change: run, revision: 1, resolution: "retry" },
    });
    await applied(run);
    expect((await files(repo))["notes.txt"]).toBe("run\n");
  });

  it("never applies a run that was stopped", async () => {
    const job = await begin(member, change);
    await accept(member, {
      version: 1, share, request: "req-" + ++requests, action: "cancel", body: { run: job.run },
    });
    const run = await job.finish();
    const later = await done(other, edit({ "other.txt": "other\n" }));
    await applied(later);
    expect(await files(repo)).toEqual({ ...before, "other.txt": "other\n" });
    expect(await entryOf(run)).toBeUndefined();
    expect((await runOf(run)).snapshot).toBeDefined();
  });

  it("finds a completion nobody was told of, after a restart", async () => {
    await reopen({ deaf: true });
    const run = await done(member, change);
    expect(await files(repo)).toEqual(before);
    await reopen();
    await appliedOnce(run);
  });

  it("applies once however often and by whomever it is asked", async () => {
    await reopen({ deaf: true });
    const run = await done(member, change);
    const batch = { runId: run, tree: "ws-1", paths: [], status: "apply" as const };
    await expect(publish(other, batch)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(publish(member, { ...batch, tree: "ws-2" })).rejects.toMatchObject({ code: "not_found" });
    let written = 0;
    disk.after = async (_op, from, to) => void (changes(from, to) && written++);
    expect(await Promise.all([publish(member, batch), publish(owner, batch), publish(member, batch)]))
      .toEqual(["applied", "applied", "applied"]);
    expect(await publish(member, batch)).toBe("applied");
    expect(written).toBe(3);
    await appliedOnce(run);
  });

  it("answers held for a change that does not go in", async () => {
    await reopen({ deaf: true });
    const job = await begin(member, edit({ "notes.txt": "run\n" }));
    await write(repo, { "notes.txt": "mine\n" });
    const run = await job.finish();
    expect(await publish(member, { runId: run, tree: "ws-1", paths: ["notes.txt"], status: "apply" })).toBe("held");
    expect((await files(repo))["notes.txt"]).toBe("mine\n");
  });
});

describe("a removal and a publication", () => {
  /** Removes the member as soon as the record names this phase, without waiting for it. */
  function removeAt(phase: string) {
    let removing: Promise<void> | undefined;
    disk.after = async (op, from) => {
      if (!removing && (await phaseSaved(op, from)) === phase) removing = removeMember(owner, member.member);
    };
    return () => removing!;
  }

  it("decided before the writing blocks it", async () => {
    const removed = removeAt("prepared");
    const run = await done(member, change);
    await held(run);
    await removed();
    expect(await files(repo)).toEqual(before);
    expect(await runOf(run)).toMatchObject({ held: "requester_removed" });
    expect((await runOf(run)).snapshot).toBeDefined();
  });

  it("decided after it does not leave it half done", async () => {
    const removed = removeAt("writing");
    const run = await done(member, change);
    await applied(run);
    await removed();
    expect(await files(repo)).toEqual(after);
  });
});

describe("reading a folder that is being written", () => {
  it("waits for the whole of it, and leaves other trees alone", async () => {
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let reached = () => {};
    const writing = new Promise<void>((resolve) => { reached = resolve; });
    let count = 0;
    disk.before = async (_op, _from, to) => {
      if (writes(repo, to) && ++count === 2) {
        reached();
        await blocked;
      }
    };
    const run = await done(member, change);
    await writing;
    let seen = 0;
    const counted = <T>(work: Promise<T>) => work.finally(() => seen++);
    const reads = Promise.all([
      counted(listAllowed(member, "ws-1")),
      counted(relatedVersion(member, "ws-1", ["notes.txt", "src/app.ts"])),
      counted(previewFiles(owner, "ws-1")),
      counted(snapshot(member, "ws-1")),
    ]);
    expect(await listAllowed(member, "ws-2")).toContain("notes.txt");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toBe(0);
    release();
    const [listed, , , taken] = await reads;
    expect(listed).toEqual(["src/app.ts", "src/new/added.ts"]);
    expect(await files(taken.root)).toEqual({ "src/app.ts": five("changed"), "src/new/added.ts": "added\n" });
    await releaseSnapshot(taken);
    await appliedOnce(run);
  });
});

describe("a daemon that dies during a publication", () => {
  it.each<[string, () => Point]>([
    ["once it is prepared", () => afterPhase("prepared")],
    ["once the writing is decided", () => afterPhase("writing")],
    ["after the first write", () => afterWrite(1)],
    ["after the second write", () => afterWrite(2)],
    ["after the last write", () => afterWrite(3)],
    ["once it is done, before anything is told or cleared", () => afterPhase("done")],
  ])("ends with the whole change applied once: %s", async (_name, point) => {
    const run = await dieAt(point());
    await open();
    await appliedOnce(run);
    await reopen();
    await appliedOnce(run);
  });

  it("takes back what it wrote when the project changed elsewhere meanwhile, and holds the run", async () => {
    const run = await dieAt(afterWrite(1));
    await write(repo, { "src/app.ts": five("mine") });
    await open();
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "src/app.ts": five("mine") });
    expect(await isThere(join(repo, "src/new"))).toBe(false);
    expect(await runOf(run)).toMatchObject({ held: "conflict" });
    expect((await runOf(run)).snapshot).toBeDefined();
    expect((await fileEvents(run)).map((event) => event.state)).toEqual(["held"]);
  });

  it("closes only that folder when a written file was changed, until it is sorted out", async () => {
    const run = await dieAt(afterWrite(2));
    await write(repo, { "src/app.ts": five("mine") });
    const left = await files(repo);
    await open();
    expect(await recover("ws-1")).toBe("blocked");
    expect(await files(repo)).toEqual(left);
    for (const read of [
      () => listAllowed(member, "ws-1"), () => previewFiles(owner, "ws-1"), () => snapshot(member, "ws-1"),
      () => relatedVersion(member, "ws-1", ["notes.txt"]),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(await listAllowed(member, "ws-2")).toContain("notes.txt");
    const elsewhere = await done(other, edit({ "notes.txt": "second\n" }), "ws-2");
    // The blocked application stays in the record, so only this run's own entry says it is over.
    await vi.waitUntil(async () => (await entryOf(elsewhere))?.state === "applied", patience);
    expect((await files(second))["notes.txt"]).toBe("second\n");

    await reopen();
    expect(await recover("ws-1")).toBe("blocked");
    expect(await files(repo)).toEqual(left);

    await write(repo, { "src/app.ts": five("changed") });
    expect(await recover("ws-1")).toBe("ready");
    await reopen();
    await appliedOnce(run);
  });

  it("leaves nothing of its own in a project on another volume", async () => {
    const elsewhere = () => Object.assign(new Error("cross-device"), { code: "EXDEV" });
    let frozen: string | undefined;
    let near = "";
    const kept = join(await folder("kept"), "near");
    disk.before = async (op, from, to) => {
      if (op !== "rename") return;
      if (crosses(from, to)) throw elsewhere();
      if (!writes(repo, to) || frozen !== undefined) return;
      frozen = await freeze();
      near = from;
    };
    const run = await done(member, change);
    await appliedOnce(run);
    disk.before = undefined;
    await close();
    // A death leaves the very file behind, which a copy of the disk does not. It
    // became the changed one, so that is it until the disk is put back.
    await rename(join(repo, "src/app.ts"), kept);
    await thaw(frozen!);
    await rename(kept, near);
    expect(Object.keys(await files(repo)).some((path) => path.includes(".gomsoon-apply-"))).toBe(true);
    await open();
    await appliedOnce(run);
  });
});

describe("a publication that cannot go on", () => {
  it("takes everything back when the disk refuses a write, and tries again", async () => {
    let refuse = true;
    let refused = 0;
    disk.before = async (_op, _from, to) => {
      if (refuse && to === join(repo, "src/new/added.ts")) {
        refused++;
        throw failing("ENOSPC");
      }
    };
    const run = await done(member, change);
    await vi.waitUntil(async () => refused && !(await record()).applications?.length, patience);
    expect(await files(repo)).toEqual(before);
    expect(await isThere(join(repo, "src/new"))).toBe(false);
    expect(publicationQueue(await record())).toEqual([run]);
    refuse = false;
    // The pass that was refused may not be over, and a call that joins it answers `held`.
    await vi.waitUntil(async () =>
      (await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" })) === "applied", patience);
    await appliedOnce(run);
  });

  it.each(["prepared", "writing", "done"])("goes by the record when saving that it is %s fails", async (phase) => {
    let failed = false;
    let written = 0;
    disk.after = async (_op, from, to) => void (changes(from, to) && written++);
    disk.before = async (op, from, to) => {
      if (failed || op !== "rename" || to !== join(home, "team", share + ".json")) return;
      if (JSON.parse(await readFile(from, "utf8")).applications?.[0]?.phase !== phase) return;
      failed = true;
      throw failing("EIO");
    };
    const run = await done(member, change);
    await vi.waitUntil(() => failed, patience);
    await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" });
    await appliedOnce(run);
    expect(written).toBe(3);
  });

  it("follows no folder that was swapped for a link", async () => {
    const outside = await folder("outside");
    await write(outside, { "app.ts": five() });
    let swapped = false;
    disk.after = async (op, from) => {
      if (swapped || (await phaseSaved(op, from)) !== "writing") return;
      swapped = true;
      await rename(join(repo, "src"), join(dirname(second), "src-moved"));
      await symlink(outside, join(repo, "src"));
    };
    const run = await done(member, change);
    await held(run);
    expect(await files(outside)).toEqual({ "app.ts": five() });
    expect((await files(repo))["notes.txt"]).toBe("notes\n");
  });

  it("keeps an edit made between two of its writes", async () => {
    let edited = false;
    disk.after = async (_op, _from, to) => {
      if (edited || !changes(_from, to)) return;
      edited = true;
      await write(repo, { "src/app.ts": five("mine") });
    };
    const run = await done(member, change);
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "src/app.ts": five("mine") });
  });
});

describe("a folder that was closed", () => {
  /** A daemon that died after two writes, with the second file then changed, so the tree is closed. */
  async function closed() {
    const run = await dieAt(afterWrite(2));
    await write(repo, { "src/app.ts": five("mine") });
    await open();
    expect(await recover("ws-1")).toBe("blocked");
    return run;
  }

  it.each([
    ["a folder that was there", "src", () => closed(), { "app.ts": five() }],
    ["a folder it made", "src/new", () => dieAt(afterWrite(3)), { "added.ts": "added\n" }],
  ])("writes nothing into %s that another has taken the place of, however often it tries",
    async (_what, path, die, inside) => {
      const run = await die();
      const aside = join(await folder("aside"), "kept");
      await rename(join(repo, path), aside);
      await write(join(repo, path), inside);
      await reopen();
      for (let attempt = 0; attempt < 2; attempt++) expect(await recover("ws-1")).toBe("blocked");
      await reopen();
      expect(await recover("ws-1")).toBe("blocked");
      expect(await files(join(repo, path))).toEqual(inside);

      await rm(join(repo, path), { recursive: true });
      await rename(aside, join(repo, path));
      if (path === "src") await write(repo, { "src/app.ts": five("changed") });
      expect(await recover("ws-1")).toBe("ready");
      await reopen();
      await appliedOnce(run);
    });

  it("does not close another folder put in its place, and stays closed itself", async () => {
    await closed();
    const aside = join(await folder("aside"), "repo");
    await rename(repo, aside);
    await mkdir(repo);
    expect(await reading(repo, async () => "read")).toBe("read");
    await rm(repo, { recursive: true });
    await rename(aside, repo);
    await expect(reading(repo, async () => "read")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("starts no new run there, and asks the provider for nothing", async () => {
    await closed();
    let asked = false;
    scripts.set("while closed", async () => void (asked = true));
    const run = await accept(other, {
      version: 1, share, request: "req-" + ++requests, action: "send",
      body: { tree: "ws-1", chat: null, provider: "codex", text: "while closed", mode: "auto" },
    });
    await ended(run);
    expect(await runOf(run)).toMatchObject({ state: "failed", failure: "unavailable" });
    expect(asked).toBe(false);
  });

  it("keeps a run that ends meanwhile in the queue, to be compared when it opens", async () => {
    const meanwhile = await begin(other, edit({ "later.txt": "later\n" }));
    let edited = false;
    disk.after = async (_op, _from, to) => {
      if (edited || to !== join(repo, "src/app.ts")) return;
      edited = true;
      await write(repo, { "src/app.ts": five("mine"), "src/new": "in the way\n" });
    };
    await done(member, change);
    await vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);
    disk.after = undefined;
    const run = await meanwhile.finish();
    expect(await runOf(run)).toMatchObject({ state: "completed", held: null });
    await rm(join(repo, "src/new"));
    await write(repo, { "src/app.ts": five("changed") });
    expect(await recover("ws-1")).toBe("ready");
    await reopen();
    await applied(run);
    expect((await files(repo))["later.txt"]).toBe("later\n");
  });
});

describe("what is taken back", () => {
  it("has its links and permission bits as they were", async () => {
    await symlink("src/app.ts", join(repo, "current"));
    await write(repo, { "run.sh": "old\n" });
    await chmod(join(repo, "run.sh"), 0o750);
    let refuse = true;
    disk.before = async (_op, _from, to) => {
      if (refuse && to === join(repo, "src/new/added.ts")) throw Object.assign(new Error("full"), { code: "ENOSPC" });
    };
    let left: Record<string, unknown> | undefined;
    disk.after = async (op, from) => {
      if (left || (await phaseSaved(op, from)) !== undefined) return;
      if (op !== "unlink" || from !== join(home, "team", share + ".pending")) return;
      const state = JSON.parse((await readFile(join(home, "team", share + ".json"), "utf8")).split("\n")[0]!);
      if (state.applications?.length === 0) {
        left = {
          link: await readlink(join(repo, "current")),
          mode: (await lstat(join(repo, "run.sh"))).mode & 0o777,
          script: await readFile(join(repo, "run.sh"), "utf8"),
        };
      }
    };
    const run = await done(member, async (work) => {
      await unlink(join(work, "current"));
      await write(work, { "run.sh": "new\n", "src/new/added.ts": "added\n" });
    });
    await vi.waitUntil(() => left, patience);
    expect(left).toEqual({ link: "src/app.ts", mode: 0o750, script: "old\n" });
    refuse = false;
    disk.before = disk.after = undefined;
    await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" });
    await applied(run);
    expect(await isThere(join(repo, "current"))).toBe(false);
    expect((await lstat(join(repo, "run.sh"))).mode & 0o777).toBe(0o750);
    expect(await readFile(join(repo, "run.sh"), "utf8")).toBe("new\n");
  });

  it("when what was kept to be written is damaged, and is then made afresh", async () => {
    const run = await dieAt(afterWrite(2));
    const [copies] = await readdir(join(home, "team-files"));
    const kept = join(home, "team-files", copies!, "apply");
    const added = createHash("sha256").update("added\n").digest("hex");
    await writeFile(join(kept, added), "damaged\n");
    await open();
    await appliedOnce(run);
  });
});

describe("a publication that has nowhere to go", () => {
  it("holds a run whose tree has gone", async () => {
    await reopen({ deaf: true });
    const run = await done(member, edit({ "notes.txt": "run\n" }), "ws-2");
    await rm(second, { recursive: true });
    expect(await publish(member, { runId: run, tree: "ws-2", paths: [], status: "apply" })).toBe("held");
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    expect(publicationQueue(await record())).toEqual([]);
  });
});

describe("a folder that became a link after a run had ended", () => {
  it.each([
    ["adds a file there", edit({ "src/added.ts": "added\n" }), ["app.ts"]],
    ["deletes a file that is gone there", (work: string) => unlink(join(work, "src/app.ts")), []],
  ])("holds a run that %s", async (_what, run_, left) => {
    await reopen({ deaf: true });
    const run = await done(member, run_);
    await rename(join(repo, "src"), join(dirname(second), "src-moved"));
    await mkdir(join(repo, "lib"));
    await write(repo, Object.fromEntries(left.map((name) => ["lib/" + name, five()])));
    await symlink("lib", join(repo, "src"));
    expect(await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" })).toBe("held");
    expect(publicationQueue(await record())).toEqual([]);
    expect(await readdir(join(repo, "lib"))).toEqual(left);
  });
});

describe("a spelling the project already has", () => {
  it("does not stand in the way of the rest of the run", async () => {
    const working = await begin(member, async (work) => {
      await rename(join(work, "notes.txt"), join(work, "Notes.txt"));
      await write(work, { "src/app.ts": five("changed") });
    });
    await rename(join(repo, "notes.txt"), join(repo, "Notes.txt"));
    await working.finish();
    await applied(working.run);
    expect(await files(repo)).toEqual({ "Notes.txt": "notes\n", "src/app.ts": five("changed"), ".env": "SECRET=1\n" });
  });
});

const failing = (code: string) => Object.assign(new Error(code), { code });
const asked = (run: string, tree = "ws-1") => ({ runId: run, tree, paths: [], status: "apply" as const });

describe("a tree that is not as it was compared each time it is to be written", () => {
  /** Met only by the look right before writing: comparing goes by the survey. */
  function onlyWhenWriting(fault: (found: { nlink: number | bigint }) => void) {
    let looks = 0;
    disk.looked = (path, found) => {
      if (path !== join(repo, "src/app.ts") || typeof found.nlink !== "number") return;
      looks++;
      fault(found);
    };
    return () => looks;
  }

  it("holds the run whole after a few comparisons, for good and in sight", async () => {
    const looks = onlyWhenWriting((found) => void (found.nlink = 2));
    const run = await done(member, change);
    await held(run);
    expect(looks()).toBe(3);
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    expect((await runOf(run)).snapshot).toBeDefined();
    expect((await fileEvents(run)).map((event) => event.state)).toEqual(["held"]);
    expect(publicationQueue(await record())).toEqual([]);
    expect(await files(repo)).toEqual(before);

    await reopen();
    expect(await publish(member, asked(run))).toBe("held");
    expect(looks()).toBe(3);
    const next = await done(other, edit({ "other.txt": "other\n" }));
    await applied(next);

    disk.looked = undefined;
    await accept(member, {
      version: 1, share, request: "req-" + ++requests, action: "resolve",
      body: { tree: "ws-1", change: run, revision: 1, resolution: "retry" },
    });
    await applied(run);
    expect(await files(repo)).toEqual({ ...after, "other.txt": "other\n" });
  });

  it("keeps the run queued, unheld, while that look itself fails", async () => {
    const looks = onlyWhenWriting(() => { throw failing("EIO"); });
    const run = await done(member, change);
    await vi.waitUntil(() => looks(), patience);
    for (let attempt = 0; attempt < 4; attempt++) expect(await publish(member, asked(run))).toBe("held");
    expect(looks()).toBeGreaterThan(3);
    expect(await runOf(run)).toMatchObject({ held: null });
    expect(await entryOf(run)).toBeUndefined();
    disk.looked = undefined;
    expect(await publish(member, asked(run))).toBe("applied");
    await appliedOnce(run);
  });

  it("does not close a folder that was being written because looking at it fails", async () => {
    const run = await dieAt(afterWrite(1));
    disk.looked = (path) => { if (path === repo) throw failing("EIO"); };
    await open();
    expect(await recover("ws-1")).toBe("blocked");
    expect((await record()).applications).toMatchObject([{ run, phase: "writing" }]);
    disk.looked = undefined;
    expect(await recover("ws-1")).toBe("ready");
    await reopen();
    await appliedOnce(run);
  });
});

describe("a disk that will not sync what writing goes by", () => {
  it.each(["/apply/steps.json", "/apply/progress"])("leaves the project as it was: %s", async (name) => {
    let refuse = true;
    let refused = 0;
    let written = 0;
    disk.syncing = (path) => {
      if (!refuse || !path.includes(name)) return;
      refused++;
      throw failing("EIO");
    };
    disk.before = async (_op, _from, to) => void (writes(repo, to) && written++);
    const run = await done(member, change);
    await vi.waitUntil(async () => refused && !(await record()).applications?.length, patience);
    expect(written).toBe(0);
    expect(await files(repo)).toEqual(before);
    expect(publicationQueue(await record())).toEqual([run]);
    refuse = false;
    // A pass that was already failing may still answer the first of these.
    await vi.waitUntil(async () => (await publish(member, asked(run))) === "applied", patience);
    await appliedOnce(run);
  });
});

describe("a tree with part of a change in a tree inside or around it", () => {
  /** The project shared anew, with a worktree inside its folder as a tree of its own. */
  async function nest() {
    await close();
    home = await folder("home");
    const inner = join(repo, "inner");
    git(repo, "worktree", "add", "-q", "-b", "inner", inner);
    added.push({ id: "ws-3", name: "inner", cwd: inner, createdAt: NOW, updatedAt: NOW });
    await shareProject();
    return inner;
  }

  it.each([
    ["inside it", "ws-3", "ws-1"],
    ["around it", "ws-1", "ws-3"],
  ])("writes nothing while the tree %s is torn, and lets that one be finished", async (_where, torn, waiting) => {
    const roots: Record<string, string> = { "ws-3": await nest(), "ws-1": repo };
    const root = roots[torn]!;
    const later = await begin(other, edit({ "later.txt": "later\n" }), waiting);
    const both = { "notes.txt": "run\n", "src/app.ts": five("run") };
    let edited = false;
    disk.after = async (_op, _from, to) => {
      if (edited || to !== join(root, "notes.txt")) return;
      edited = true;
      await write(root, { "notes.txt": "mine\n", "src/app.ts": five("mine") });
    };
    await done(member, edit(both), torn);
    await vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);
    disk.after = undefined;
    const run = await later.finish();

    expect(await publish(other, asked(run, waiting))).toBe("held");
    expect(await isThere(join(roots[waiting]!, "later.txt"))).toBe(false);
    expect(await runOf(run)).toMatchObject({ held: null });
    expect(publicationQueue(await record())).toContain(run);

    await write(root, both);
    expect(await recover(torn)).toBe("ready");
    expect(await publish(other, asked(run, waiting))).toBe("applied");
    expect(await isThere(join(roots[waiting]!, "later.txt"))).toBe(true);
  });

  it("is not read through the tree around it once it has been moved inside that one", async () => {
    const inner = await nest();
    let edited = false;
    disk.after = async (_op, _from, to) => {
      if (edited || to !== join(inner, "notes.txt")) return;
      edited = true;
      await write(inner, { "notes.txt": "mine\n", "src/app.ts": five("mine") });
    };
    await done(member, edit({ "notes.txt": "run\n", "src/app.ts": five("run") }), "ws-3");
    await vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);
    disk.after = undefined;
    await rename(inner, join(repo, "moved"));
    await expect(listAllowed(member, "ws-1")).rejects.toMatchObject({ code: "unavailable" });
    await expect(snapshot(member, "ws-1")).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("what the owner makes while a change is being written", () => {
  /** Once, right after or before the daemon puts something at `path`. */
  function meanwhile(when: "before" | "after", path: () => string, make: () => Promise<unknown>) {
    let made = false;
    disk[when] = async (_op, _from, to) => {
      if (made || (to !== path() && _from !== path())) return;
      made = true;
      await make();
    };
    return () => made;
  }

  it("is not written over where a new file was to go", async () => {
    const file = () => join(repo, "src/new/added.ts");
    meanwhile("before", file, () => writeFile(file(), "mine\n"));
    const run = await done(member, change);
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "src/new/added.ts": "mine\n" });
  });

  it("is kept under another spelling of a folder on the way", async () => {
    meanwhile("after", () => join(repo, "src/app.ts"), () => write(repo, { "src/New/added.ts": "mine\n" }));
    const run = await done(member, change);
    await vi.waitUntil(async () => {
      const state = await record();
      return state.publications.some((entry) => entry.run === run) && !state.applications?.length;
    }, patience);
    expect((await files(repo))["src/New/added.ts"]).toBe("mine\n");
  });

  it("is left where it was an empty folder, when the change is taken back", async () => {
    const made = meanwhile("after", () => join(repo, "notes.txt"), () => mkdir(join(repo, "src/new")));
    disk.before = async (_op, _from, to) => {
      if (to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
    };
    await done(member, change);
    await vi.waitUntil(async () => made() && !(await record()).applications?.length, patience);
    expect(await files(repo)).toEqual(before);
    expect(await isThere(join(repo, "src/new"))).toBe(true);
  });

  it.each(["applied", "taken back"])(
    "is not removed where it has a name such as is used beside a file on another volume: %s",
    async (end) => {
      disk.before = async (op, from, to) => {
        if (op !== "rename") return;
        if (crosses(from, to)) throw failing("EXDEV");
        if (end === "taken back" && to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
      };
      const working = await begin(member, change);
      const theirs = {
        [`.gomsoon-apply-${working.run}-0`]: "mine 0\n",
        [`src/.gomsoon-apply-${working.run}-1`]: "mine 1\n",
      };
      await write(repo, theirs);
      await working.finish();
      if (end === "applied") await applied(working.run);
      else {
        await vi.waitUntil(async () => (await runOf(working.run)).reported &&
          !(await record()).applications?.length, patience);
        await publish(member, asked(working.run));
      }
      expect(await files(repo)).toEqual({ ...(end === "applied" ? after : before), ...theirs });
    });

  it("reads past a note that was cut short", async () => {
    const run = await dieAt(afterWrite(2));
    const [kept] = await readdir(join(home, "team-files"));
    await appendFile(join(home, "team-files", kept!, "apply", "progress"), '\n@{"at":"sr');
    await appendFile(join(home, "team-files", kept!, "apply", "progress"), "\n+2\n\n-2\n");
    await open();
    await appliedOnce(run);
  });

  it("ends once though a new file still had its other name when the daemon died", async () => {
    const run = await dieAt(afterWrite(3));
    const [kept] = await readdir(join(home, "team-files"));
    const staged = join(home, "team-files", kept!, "apply", "next-2");
    await rm(staged, { force: true });
    await link(join(repo, "src/new/added.ts"), staged);
    await open();
    await appliedOnce(run);
  });
});

/** A change to two files, one of which the project already has as the run leaves it. */
const both = edit({ "notes.txt": "run\n", "src/app.ts": five("run") });
async function oneAlreadyThere() {
  const working = await begin(member, both);
  await write(repo, { "notes.txt": "run\n" });
  return working.finish();
}
/** What is kept of the one run for writing it. */
async function applyCopies() {
  const [kept] = await readdir(join(home, "team-files"));
  return readdir(join(home, "team-files", kept!, "apply"));
}
const torn = () => vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);

describe("a project folder that is moved while it is being written", () => {
  it.each(["after the first write", "before anything is taken back", "after the last write"])(
    "has nothing written where it was, and is not called done: %s", async (when) => {
      const aside = join(await folder("aside"), "repo");
      const there = { "src/app.ts": five(), "notes.txt": "notes\n" };
      let moved = false;
      const move = async () => {
        moved = true;
        await rename(repo, aside);
        await mkdir(repo);
        await write(repo, there);
      };
      const added = join(repo, "src/new/added.ts");
      disk.before = async (_op, _from, to) => {
        if (moved || when !== "before anything is taken back" || to !== added) return;
        await move();
        throw failing("ENOSPC");
      };
      disk.after = async (_op, from, to) => {
        if (moved) return;
        if (when === "after the first write" && from === join(repo, "notes.txt")) await move();
        if (when === "after the last write" && to === added) await move();
      };
      const run = await done(member, change);
      await torn();
      expect(await files(repo)).toEqual(there);
      expect((await entryOf(run))?.state).not.toBe("applied");
      expect((await runOf(run)).snapshot).toBeDefined();
      expect((await applyCopies()).length).toBeGreaterThan(1);
      // The folder that holds part of the change is not read by another path to it either.
      for (const path of [aside, join(aside, "src")]) {
        await expect(reading(path, async () => "read")).rejects.toMatchObject({ code: "unavailable" });
      }

      disk.before = disk.after = undefined;
      await rm(repo, { recursive: true });
      await rename(aside, repo);
      expect(await recover("ws-1")).toBe("ready");
      await vi.waitUntil(async () => (await publish(member, asked(run))) === "applied", patience);
      await reopen();
      await appliedOnce(run);
    });
});

describe("a path there was nothing to write at", () => {
  it.each(["once the writing is decided", "after the other is written"])(
    "is looked at again after a restart: %s", async (when) => {
      const point = when === "once the writing is decided" ? afterPhase("writing") : afterWrite(1);
      const run = await dieAt(point, "after", oneAlreadyThere);
      await write(repo, { "notes.txt": "mine\n" });
      await open();
      await held(run);
      expect(await files(repo)).toEqual({ ...before, "notes.txt": "mine\n" });
      expect(await runOf(run)).toMatchObject({ held: "conflict" });
    });

  it("is looked at again before the change is called done", async () => {
    let edited = false;
    disk.after = async (_op, _from, to) => {
      if (edited || to !== join(repo, "src/app.ts")) return;
      edited = true;
      await write(repo, { "notes.txt": "mine\n" });
    };
    const run = await oneAlreadyThere();
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "notes.txt": "mine\n" });
  });
});

describe("a volume that cannot put a file in place without writing over one", () => {
  it("has nothing written to it, and the run is held", async () => {
    disk.unlinkable = true;
    let placed = 0;
    disk.before = async (_op, from, to) => {
      if (changes(from, to)) placed++;
      if (to === join(repo, "src/new/added.ts")) await writeFile(to, "mine\n");
    };
    const run = await done(member, change);
    await held(run);
    expect(placed).toBe(0);
    expect(await files(repo)).toEqual(before);
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
  });

  it("gets no deleted file back over one made meanwhile, and stays closed", async () => {
    const run = await dieAt(afterWrite(1));
    await write(repo, { "src/app.ts": five("mine") });
    disk.unlinkable = true;
    disk.before = async (_op, _from, to) => {
      if (to === join(repo, "notes.txt")) await writeFile(to, "mine\n");
    };
    await open();
    expect(await recover("ws-1")).toBe("blocked");
    expect(await isThere(join(repo, "notes.txt"))).toBe(false);
    disk.before = undefined;
    disk.unlinkable = false;
    expect(await recover("ws-1")).toBe("ready");
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "src/app.ts": five("mine") });
  });
});

describe("an editor that saves while a file is being replaced or removed", () => {
  /** As editors do: a new file put in the old one's place, or written into it. */
  async function save(how: string, path: string) {
    if (how === "into it") return writeFile(path, "theirs\n");
    await writeFile(path + ".swp", "theirs\n");
    await rename(path + ".swp", path);
  }

  it.each([
    ["replaced", "by renaming over it", "src/app.ts"], ["replaced", "into it", "src/app.ts"],
    ["removed", "by renaming over it", "notes.txt"], ["removed", "into it", "notes.txt"],
  ])("keeps the save of a file that is about to be %s, saved %s", async (_what, how, path) => {
    let made = false;
    disk.before = async (_op, from, to) => {
      if (made || (from !== join(repo, path) && to !== join(repo, path))) return;
      made = true;
      await save(how, join(repo, path));
    };
    const run = await done(member, change);
    await held(run);
    expect(await files(repo)).toEqual({ ...before, [path]: "theirs\n" });
  });

  it("keeps a file saved where the old one had just been moved from", async () => {
    const path = () => join(repo, "src/app.ts");
    let made = false;
    disk.before = async (_op, from, to) => {
      if (made || to !== path() || from === path()) return;
      made = true;
      await save("into it", path());
    };
    const run = await done(member, change);
    await held(run);
    expect(await files(repo)).toEqual({ ...before, "src/app.ts": "theirs\n" });
  });

  it("keeps what is written, through a file held open, into the one it moved aside", async () => {
    const path = () => join(repo, "src/app.ts");
    let kept: Awaited<ReturnType<typeof openFile>> | undefined;
    let written = false;
    disk.before = async (_op, from, to) => {
      if (!kept && (from === path() || to === path())) kept = await openFile(path(), "r+");
    };
    disk.after = async (_op, _from, to) => {
      if (written || to !== join(repo, "src/new/added.ts")) return;
      written = true;
      await kept!.write("ONE", 0);
      await kept!.close();
    };
    const run = await done(member, change);
    await held(run);
    expect((await files(repo))["src/app.ts"]).toBe("ONE" + five().slice(3));
    expect(await isThere(join(repo, "src/new"))).toBe(false);
  });
});

describe("what was moved aside", () => {
  const path = () => join(repo, "src/app.ts");

  it("goes back where a save that stood in the new file's way is gone again", async () => {
    let made = false;
    let gone = false;
    disk.before = async (_op, from, to) => {
      if (made || to !== path() || from === path()) return;
      made = true;
      await writeFile(path(), "theirs\n");
    };
    // The next thing noted is that the step is given up.
    disk.syncing = (file) => {
      if (!made || gone || !file.endsWith("/apply/progress")) return;
      gone = true;
      rmSync(path());
    };
    const run = await done(member, change);
    await appliedOnce(run);
    expect(gone).toBe(true);
  });

  it("is kept when its folder is exchanged before the new file is in place", async () => {
    let made = false;
    disk.before = async (_op, from, to) => {
      if (made || to !== path() || from === path()) return;
      made = true;
      await rename(join(repo, "src"), join(repo, "src-before"));
      await write(repo, { "src/app.ts": "theirs\n" });
    };
    await done(member, change);
    await vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);
    const [copies] = await readdir(join(home, "team-files"));
    expect(await readFile(join(home, "team-files", copies!, "apply", "old-1"), "utf8")).toBe(five());
    expect((await files(repo))["src/app.ts"]).toBe("theirs\n");
  });

  it("goes back also when it is a folder that had just taken the file's place", async () => {
    let made = false;
    disk.before = async (_op, from) => {
      if (made || from !== path()) return;
      made = true;
      await rm(path());
      await write(repo, { "src/app.ts/theirs.ts": "theirs\n" });
    };
    const run = await done(member, change);
    await held(run);
    expect(await files(repo)).toEqual({ "notes.txt": "notes\n", ".env": "SECRET=1\n", "src/app.ts/theirs.ts": "theirs\n" });
  });

  it("is kept when it is written into after the change is called done", async () => {
    let kept: Awaited<ReturnType<typeof openFile>> | undefined;
    disk.before = async (_op, from) => {
      if (!kept && from === path()) kept = await openFile(path(), "r+");
    };
    let written = false;
    disk.after = async (op, from) => {
      if (written || (await phaseSaved(op, from)) !== "done") return;
      written = true;
      await kept!.write("ONE", 0);
      await kept!.close();
    };
    const run = await done(member, change);
    await vi.waitUntil(async () => written && !(await record()).applications?.length, patience);
    expect((await entryOf(run))?.state).toBe("applied");
    expect(await files(repo)).toEqual(after);
    expect((await runOf(run)).snapshot).toBeDefined();
    const [copies] = await readdir(join(home, "team-files"));
    expect(await readFile(join(home, "team-files", copies!, "apply", "old-1"), "utf8")).toBe("ONE" + five().slice(3));
  });
});

/** Puts an empty folder where the project, or the folder of `app.ts`, was. Its whole listing must stay as it is. */
async function exchange(which: "project" | "file"): Promise<() => Promise<string[]>> {
  const at = which === "project" ? repo : join(repo, "src");
  const moved = at + "-moved";
  renameSync(at, moved);
  if (which === "project") temporary.push(moved);
  mkdirSync(which === "project" ? join(repo, "src") : at, { recursive: true });
  return async () => (await readdir(at, { recursive: true })).sort();
}
const untouched = (which: "project" | "file") => (which === "project" ? ["src"] : []);
/** Puts the folder that `exchange` moved away back where it was. */
async function moveBack(which: "project" | "file") {
  const at = which === "project" ? repo : join(repo, "src");
  await rm(at, { recursive: true });
  await rename(at + "-moved", at);
}
const blocked = () => vi.waitUntil(async () => (await record()).applications?.[0]?.phase === "blocked", patience);
/** A file kept in the run's own folder. */
async function copy(name: string): Promise<string> {
  const [copies] = await readdir(join(home, "team-files"));
  return readFile(join(home, "team-files", copies!, "apply", name), "utf8");
}
const retried = (run: string) => vi.waitUntil(async () =>
  (await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" })) === "applied", patience);

describe.each(["project", "file"] as const)("an empty %s folder put where the old one was", (which) => {
  const path = () => join(repo, "src/app.ts");

  it("gets no new file once the original has been moved out", async () => {
    let listing: (() => Promise<string[]>) | undefined;
    disk.after = async (_op, from, to) => {
      if (!listing && from === path() && to !== path()) listing = await exchange(which);
    };
    const run = await done(member, change);
    await blocked();
    expect(await listing!()).toEqual(untouched(which));
    expect(await copy("old-1")).toBe(five());

    await moveBack(which);
    await retried(run);
    await appliedOnce(run);
  });

  it("gets nothing linked once the file to link has been made beside the path", async () => {
    let listing: (() => Promise<string[]>) | undefined;
    disk.before = async (op, from, to) => {
      if (op === "rename" && crosses(from, to)) throw failing("EXDEV");
    };
    let syncs = 0;
    let exchanged: Promise<() => Promise<string[]>> | undefined;
    // Its second sync is the last thing done to it before it is linked.
    disk.syncing = (file) => {
      if (file.startsWith(join(repo, "src/.gomsoon-apply-")) && file.endsWith("-1") && ++syncs === 2) {
        exchanged = exchange(which);
      }
    };
    const run = await done(member, change);
    await vi.waitUntil(() => exchanged, patience);
    // Answers once the pass that met it is over, which takes the record up again at once.
    await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" });
    expect((await record()).applications?.[0]?.phase).toBe("blocked");
    listing = await exchanged!;
    expect(await listing()).toEqual(untouched(which));

    disk.syncing = undefined;
    await moveBack(which);
    await retried(run);
    await appliedOnce(run);
  });

  it("gets no original put back while a change is being taken back", async () => {
    let exchanged: Promise<() => Promise<string[]>> | undefined;
    disk.before = async (_op, _from, to) => {
      if (to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
    };
    // What was written has just been taken out, and the original comes next.
    disk.after = async (_op, from, to) => {
      if (!exchanged && from === path() && to.endsWith("/apply/gone-1")) exchanged = exchange(which);
    };
    await done(member, change);
    await blocked();
    expect(await (await exchanged!)()).toEqual(untouched(which));
    expect(await copy("old-1")).toBe(five());
  });
});

describe("a folder put in just as a change is about to be taken back", () => {
  it("has nothing taken out of it or put into it", async () => {
    let made = false;
    disk.before = async (_op, _from, to) => {
      if (to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
    };
    disk.syncing = (file) => {
      if (made || !file.endsWith("/apply/progress") || !readFileSync(file, "utf8").includes("\n~1\n")) return;
      made = true;
      renameSync(join(repo, "src"), join(repo, "src-moved"));
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src/app.ts"), five("changed"));
    };
    await done(member, change);
    await blocked();
    expect(await readdir(join(repo, "src"))).toEqual(["app.ts"]);
    expect(await readFile(join(repo, "src/app.ts"), "utf8")).toBe(five("changed"));
    expect(await copy("old-1")).toBe(five());
  });
});

describe("a folder the owner made on the way after the writing was prepared", () => {
  const made = () => join(repo, "src/new");
  /** Makes it just as the writing is decided. */
  const make: NonNullable<typeof disk.after> = async (op, from) => {
    if ((await phaseSaved(op, from)) === "writing" && !(await isThere(made()))) await mkdir(made());
  };

  it("is not written in once another has taken its place, without comparing again", async () => {
    let prepared = 0;
    let comparisons = 0;
    disk.after = async (op, from, to) => {
      await make(op, from, to);
      if ((await phaseSaved(op, from)) === "prepared") prepared++;
      if (to === join(made(), "added.ts")) comparisons ||= prepared;
    };
    let exchanged = false;
    disk.syncing = (file) => {
      if (exchanged || !file.endsWith("/apply/progress") || !readFileSync(file, "utf8").includes("\n+2\n")) return;
      exchanged = true;
      renameSync(made(), made() + "-moved");
      mkdirSync(made());
    };
    const run = await done(member, change);
    await appliedOnce(run);
    expect(comparisons).toBe(2);
  });

  it("is still the one looked for after a restart", async () => {
    await dieAt(async (_op, _from, to) => to === join(made(), "added.ts"), "before", () => {
      disk.after = make;
      return done(member, change);
    });
    await rename(made(), made() + "-moved");
    await mkdir(made());
    await open();
    await blocked();
    expect(await readdir(made())).toEqual([]);
  });
});

describe("a folder that cannot be synced after something is put in it", () => {
  const adds = edit({ "src/added.ts": "added\n" });
  const oneMore = { ...before, "src/added.ts": "added\n" };
  it.each([
    // What is written, where, at which step, to end with, and whether its folder stays when taken back.
    ["a replaced file", change, "src/app.ts", 1, after, true],
    ["a new file", adds, "src/added.ts", 0, oneMore, true],
    ["a new file in a new folder", change, "src/new/added.ts", 2, after, false],
  ] as const)("does not let %s be noted as written or the change be called done", async (
    _name, work, path, step, expected, stays,
  ) => {
    let refuse = true;
    let linked = false;
    let noted = false;
    let refused = 0;
    let prepared = 0;
    disk.after = async (op, from, to) => {
      if (to === join(repo, path) && from !== to) linked = true;
      if ((await phaseSaved(op, from)) === "prepared") prepared++;
    };
    disk.syncing = (file) => {
      if (refuse && file.endsWith("/apply/progress")) {
        noted ||= readFileSync(file, "utf8").includes(`\n=${step}\n`);
      }
      if (!refuse || !linked || file !== dirname(join(repo, path))) return;
      refused++;
      throw failing("EIO");
    };
    const run = await done(member, work);
    // The third refusal is in a later attempt, a second after the first.
    await vi.waitUntil(() => refused >= 3, patience);
    expect(noted).toBe(false);
    expect((await entryOf(run))?.state).not.toBe("applied");
    // A folder made for the run goes when it is taken back, and then there is nothing left to sync.
    if (stays) {
      expect((await record()).applications?.[0]?.phase).toBe("writing");
      expect(prepared).toBe(1);
    }
    refuse = false;
    await retried(run);
    await applied(run);
    expect(await files(repo)).toEqual(expected);
  }, 15_000);

  it("does not let the change be called done after a restart", async () => {
    const run = await dieAt(afterWrite(3));
    let refused = 0;
    let refuse = true;
    disk.syncing = (file) => {
      if (!refuse || file !== join(repo, "src/new")) return;
      refused++;
      throw failing("EIO");
    };
    await open();
    await vi.waitUntil(() => refused, patience);
    expect((await record()).applications?.[0]?.phase).toBe("writing");
    expect((await entryOf(run))?.state).not.toBe("applied");
    expect(await copy("old-1")).toBe(five());
    refuse = false;
    await retried(run);
    await appliedOnce(run);
  });

  it("keeps the moved original until what it was put back as is on disk", async () => {
    let refuse = true;
    let back = false;
    let refused = 0;
    disk.before = async (_op, _from, to) => {
      if (refuse && to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
    };
    disk.after = async (_op, from, to) => {
      if (from.endsWith("/apply/old-1") && to === join(repo, "src/app.ts")) back = true;
    };
    disk.syncing = (file) => {
      if (!refuse || !back || file !== join(repo, "src")) return;
      refused++;
      throw failing("EIO");
    };
    const run = await done(member, change);
    await vi.waitUntil(() => refused >= 2, patience);
    expect(await copy("old-1")).toBe(five());
    refuse = false;
    await retried(run);
    await appliedOnce(run);
  }, 15_000);
});

describe("a folder that goes while a finished change is put on disk", () => {
  /** Runs `then` at the first sync of `at` once step `last` is noted as written. */
  function whileSettling(last: number, at: string, then: () => void) {
    let written = false;
    let made = false;
    disk.syncing = (file) => {
      if (file.endsWith("/apply/progress")) written ||= readFileSync(file, "utf8").includes(`\n=${last}\n`);
      else if (written && !made && file === at) {
        made = true;
        then();
      }
    };
    return () => made;
  }
  /** The record stays closed over the copies, until the folder is back. */
  async function keptUntilBack(run: string, made: () => boolean, copyOf: string, gone: string) {
    await vi.waitUntil(made, patience);
    await publish(member, asked(run));
    expect((await record()).applications?.[0]?.phase).toBe("blocked");
    expect((await entryOf(run))?.state).not.toBe("applied");
    expect(await copy(copyOf)).toBe(five());
    disk.syncing = undefined;
    await rm(gone, { recursive: true, force: true });
    await rename(gone + "-moved", gone);
    await retried(run);
  }

  it.each([
    ["the project folder is exchanged during the last sync", "src/new", "", "src/new"],
    ["the folder of the new file is exchanged during its own", "src/new", "src/new", "src/new"],
    ["a folder above is moved away before its turn", "", "src", undefined],
  ] as const)("is not called done: %s", async (_name, during, gone, inItsPlace) => {
    const at = join(repo, gone);
    if (!gone) temporary.push(at + "-moved");
    const made = whileSettling(2, join(repo, during), () => {
      renameSync(at, at + "-moved");
      if (inItsPlace) mkdirSync(join(repo, inItsPlace), { recursive: true });
    });
    const run = await done(member, change);
    await keptUntilBack(run, made, "old-1", at);
    await appliedOnce(run);
  });

  it("is not called done where the folder a file was deleted from goes", async () => {
    const at = join(repo, "src");
    const made = whileSettling(0, repo, () => renameSync(at, at + "-moved"));
    const run = await done(member, (work) => unlink(join(work, "src/app.ts")));
    await keptUntilBack(run, made, "old-0", at);
    await applied(run);
    expect(await files(repo)).toEqual({ "notes.txt": "notes\n", ".env": "SECRET=1\n" });
  });

  it("is done where a new file and its folder were there already, just as the run has them", async () => {
    disk.after = async (op, from) => {
      if ((await phaseSaved(op, from)) === "writing" && !(await isThere(join(repo, "src/new")))) {
        await write(repo, { "src/new/added.ts": "added\n" });
      }
    };
    const run = await done(member, change);
    await appliedOnce(run);
  });
});

describe("a change that is taken back", () => {
  it("does not keep the tree closed over a folder it never wrote in, now a link to itself", async () => {
    const elsewhere = join(await folder("moved"), "src");
    let looped = false;
    disk.after = async (op, from) => {
      if (looped || (await phaseSaved(op, from)) !== "writing") return;
      looped = true;
      await rename(join(repo, "src"), elsewhere);
      await symlink("src", join(repo, "src"));
    };
    await done(member, change);
    await vi.waitUntil(async () => looped && !(await record()).applications?.length, patience);
    expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("notes\n");
    expect(await recover("ws-1")).toBe("ready");
  });

  it("does not sync another folder in place of one it wrote in", async () => {
    let refuse = true;
    let back = false;
    let exchanged = false;
    disk.before = async (_op, _from, to) => {
      if (refuse && to === join(repo, "src/new/added.ts")) throw failing("ENOSPC");
    };
    // The last file to be put back, after which only the syncs are left.
    disk.after = async (_op, from, to) => {
      if (from.endsWith("/apply/old-0") && to === join(repo, "notes.txt")) back = true;
    };
    disk.syncing = (file) => {
      if (!back || exchanged || file !== repo) return;
      exchanged = true;
      renameSync(join(repo, "src"), join(repo, "src-moved"));
      mkdirSync(join(repo, "src"));
    };
    const run = await done(member, change);
    await vi.waitUntil(() => exchanged, patience);
    await publish(member, asked(run));
    expect((await record()).applications?.[0]?.phase).toBe("blocked");
    refuse = false;
    await rm(join(repo, "src"), { recursive: true });
    await rename(join(repo, "src-moved"), join(repo, "src"));
    await retried(run);
    await appliedOnce(run);
  });

  it("is not forgotten until what is left above a folder it removed is synced", async () => {
    let refuse = true;
    let tried = false;
    let refused = 0;
    disk.before = async (_op, _from, to) => {
      if (!refuse || to !== join(repo, "lib/new/added.ts")) return;
      tried = true;
      throw failing("ENOSPC");
    };
    disk.syncing = (file) => {
      if (!refuse || !tried || file !== repo || existsSync(join(repo, "lib"))) return;
      refused++;
      throw failing("EIO");
    };
    const run = await done(member, edit({ "lib/new/added.ts": "added\n" }));
    await vi.waitUntil(() => refused >= 2, patience);
    expect((await record()).applications?.[0]?.phase).toBe("writing");
    refuse = false;
    await retried(run);
    await applied(run);
    expect(await files(repo)).toEqual({ ...before, "lib/new/added.ts": "added\n" });
  }, 15_000);
});

describe("a record that cannot be read just now", () => {
  it("does not let a tree be called ready", async () => {
    const unread = "share-unread";
    const file = join(home, "team", unread + ".json");
    const state = JSON.parse((await readFile(join(home, "team", share + ".json"), "utf8")).split("\n")[0]!);
    await writeFile(file, JSON.stringify({ ...state, share: unread }));
    let refused = 0;
    disk.reading = (path) => {
      if (path !== file) return;
      refused++;
      throw failing("EIO");
    };
    expect(await recover("ws-1")).toBe("blocked");
    expect(refused).toBeGreaterThan(0);
    disk.reading = undefined;
    expect(await recover("ws-1")).toBe("ready");
  });
});

describe("a retry the history never heard of", () => {
  it("is told at the next start, once", async () => {
    const limited = "job-" + ++requests;
    let refuse = true;
    scripts.set(limited, async () => {
      if (refuse) throw new ProviderRunError("usage_limit");
    });
    const first = await accept(member, {
      version: 1, share, request: "req-" + ++requests, action: "send",
      body: { tree: "ws-1", chat: null, provider: "codex", text: limited, mode: "auto" },
    });
    await ended(first);
    refuse = false;
    let frozen: string | undefined;
    disk.after = async (op, from) => {
      if (frozen !== undefined || op !== "unlink" || from !== join(home, "team", share + ".pending")) return;
      const state = JSON.parse((await readFile(join(home, "team", share + ".json"), "utf8")).split("\n")[0]!);
      if (state.runs.some((run: { retriedAs?: string }) => run.retriedAs)) frozen = await freeze();
    };
    const request: TeamRequest =
      { version: 1, share, request: "req-" + ++requests, action: "retry", body: { run: first } };
    await ended(await accept(member, request));
    disk.after = undefined;
    await close();
    await thaw(frozen!);
    await open();
    const told = async () => (await history(owner, 0)).flatMap((event) =>
      event.type === "limit" && event.body.run === first ? [event.body.state] : []);
    expect(await told()).toEqual(["waiting", "cleared"]);
    await reopen();
    expect(await told()).toEqual(["waiting", "cleared"]);
  });
});
