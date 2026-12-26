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
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { TeamEventSchema, type Actor, type TeamRequest } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/** What happens around each rename and unlink of the daemon's. */
const disk = vi.hoisted(() => ({
  before: undefined as undefined | ((op: "rename" | "unlink", from: string, to: string) => Promise<void>),
  after: undefined as undefined | ((op: "rename" | "unlink", from: string, to: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      await disk.before?.("rename", from, to);
      await real.rename(from, to);
      await disk.after?.("rename", from, to);
    },
    unlink: async (path: string) => {
      await disk.before?.("unlink", path, path);
      await real.unlink(path);
      await disk.after?.("unlink", path, path);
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
      runProvider: async function* (guest, _who, prompt) {
        await scripts.get(prompt)!((guest as unknown as { work: string }).work);
        yield "done";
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
  return (await actorFor(share, device))!;
}

async function close() {
  await sharing?.close();
  sharing = undefined;
}

async function reopen(options?: { deaf?: boolean }) {
  await close();
  await open(options);
}

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", await folder("config"));
  home = await folder("home");
  repo = await folder("repo");
  second = join(await folder("trees"), "second");
  await write(repo, { "src/app.ts": five(), "notes.txt": "notes\n", ".env": "SECRET=1\n" });
  git(repo, "init", "-q");
  git(repo, "add", "--", "src", "notes.txt");
  git(repo, "commit", "-q", "-m", "start");
  git(repo, "worktree", "add", "-q", "-b", "second", second);
  await open();
  const preview = await sharing!.preview("ws-1");
  share = await sharing!.startShare("ws-1", preview.preview);
  owner = (await actorFor(share, "host"))!;
  member = await admit("device-b", "Sam");
  other = await admit("device-c", "Kim");
});

afterEach(async () => {
  disk.before = disk.after = undefined;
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
  return async (_op, _from, to) => writes(repo, to) && ++seen === count;
};

/**
 * Runs `change` to the end, and then leaves the disk as it was right after the
 * step `point` names, with the daemon closed.
 */
async function dieAt(point: Point, when: "before" | "after" = "after") {
  let frozen: string | undefined;
  disk[when] = async (op, from, to) => {
    if (frozen === undefined && (await point(op, from, to))) frozen = await freeze();
  };
  const run = await done(member, change);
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
    disk.after = async (_op, _from, to) => void (writes(repo, to) && written++);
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
    disk.before = async (op, from, to) => {
      if (op !== "rename" || !writes(repo, to)) return;
      if (!from.startsWith(repo + "/")) throw elsewhere();
      frozen ??= await freeze();
    };
    const run = await done(member, change);
    await appliedOnce(run);
    disk.before = undefined;
    await close();
    await thaw(frozen!);
    expect(Object.keys(await files(repo)).some((path) => path.includes(".gomsoon-apply-"))).toBe(true);
    await open();
    await appliedOnce(run);
  });
});

describe("a publication that cannot go on", () => {
  const failing = (code: string) => Object.assign(new Error(code), { code });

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
    expect(await publish(member, { runId: run, tree: "ws-1", paths: [], status: "apply" })).toBe("applied");
    await appliedOnce(run);
  });

  it.each(["prepared", "writing", "done"])("goes by the record when saving that it is %s fails", async (phase) => {
    let failed = false;
    let written = 0;
    disk.after = async (_op, _from, to) => void (writes(repo, to) && written++);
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
      if (edited || !writes(repo, to)) return;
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

  it("is opened once its files are right again, also in a folder made anew", async () => {
    const run = await closed();
    await rm(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src"), "a file for now\n");
    expect(await recover("ws-1")).toBe("blocked");
    await rm(join(repo, "src"));
    await write(repo, { "src/app.ts": five("changed") });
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
