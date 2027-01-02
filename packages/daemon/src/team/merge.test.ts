/**
 * What becomes of a run's changes: compared with the project as it is now, held
 * as a whole, asked for again or thrown away. Sharing, membership, the journal,
 * history, copies, git and the coordinator are the real ones, on temporary
 * folders. Only the VM and the provider inside it are stand-ins.
 *
 * Nothing under test writes to the project. `publish` here stands in for the
 * later step that does.
 */
import { setRunAccess } from "./ai-fixture.test-support.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TeamEventSchema, TeamResponseSchema, type Actor, type TeamRequest } from "@gomsoon/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetTeamRequests, ownerDesk } from "./commands.js";
import { endedChanges, heldChange, heldRuns, publicationQueue, resolveHeld } from "./conflicts.js";
import { openEnded, openHeld, type Download } from "./download.js";
import { dropShare } from "./egress.js";
import { approveInvite, createInvite, enroll } from "./enrollment.js";
import { grantFile } from "./files.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import type { Guest } from "./guest.js";
import { history } from "./history.js";
import { transact } from "./journal.js";
import { batchStatus, clashingNames, compare, contentPath } from "./merge.js";
import { actorFor, endShare, removeMember } from "./roster.js";
import { createSharing, type Sharing, type SharingHost } from "./share.js";
import { relatedVersion } from "./snapshot.js";
import { accept, archive, collected, prepare } from "./turns.js";

const hooks = vi.hoisted(() => ({
  /** Runs once a survey is done with the files, before its caller goes on. */
  surveyed: undefined as undefined | (() => Promise<void>),
  /** Names are looked up as they are spelled. */
  exact: false,
  /** A folder that answers with a second spelling of its rules file, listed before or after the first. */
  twin: undefined as undefined | { folder: string; first: boolean },
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const { basename, dirname } = await import("node:path");
  /**
   * A volume that tells case apart: a name is found only as it is spelled. This
   * stands in for one where the machine's own does not.
   */
  const spelled = async (path: unknown) => {
    if (!hooks.exact) return;
    const name = basename(String(path));
    const names = await real.readdir(dirname(String(path))).catch(() => [] as string[]);
    if (!names.includes(name) && names.some((found) => found.toLowerCase() === name.toLowerCase())) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
  };
  const open = async (...args: Parameters<typeof real.open>) => {
    await spelled(args[0]);
    const handle = await real.open(...args);
    const realSync = handle.sync.bind(handle);
    // Skip physical fsync on throwaway temp dirs while preserving closed-fd errors.
    handle.sync = async () => {
      if (handle.fd < 0) await realSync();
    };
    return handle;
  };
  const lstat = async (...args: Parameters<typeof real.lstat>) => {
    await spelled(args[0]);
    return real.lstat(...args);
  };
  const readdir = async (path: string, options?: { encoding?: string }) => {
    const names: unknown[] = await real.readdir(path, options as never);
    if (path.replace(/\/$/, "") !== hooks.twin?.folder) return names;
    const second = options?.encoding === "buffer" ? Buffer.from(".GOMSOONIGNORE") : ".GOMSOONIGNORE";
    return hooks.twin.first ? [second, ...names] : [...names, second];
  };
  return { ...real, open, lstat, readdir };
});
vi.mock("./ignore.js", async (original) => {
  const real = await original<typeof import("./ignore.js")>();
  const survey = async (...args: Parameters<typeof real.survey>) => {
    const found = await real.survey(...args);
    const then = hooks.surveyed;
    hooks.surveyed = undefined;
    await then?.();
    return found;
  };
  return { ...real, survey };
});

const NOW = "2026-01-01T00:00:00.000Z";
/** Whether temporary folders keep apart names that differ only in case. */
const caseSensitive = !existsSync(tmpdir().toUpperCase());

/** What the provider stand-in does in its VM for each prompt. */
const scripts = new Map<string, (work: string) => Promise<void>>();
const temporary: string[] = [];
let sharing: Sharing | undefined;
let host: SharingHost;
let repo: string;
let share: string;
let owner: Actor;
let member: Actor;
let other: Actor;
let requests = 0;
/** Runs that publication was told to look at. */
let nudged: string[] = [];
/** Set to make every VM refuse to give its work back. */
let uncollectable = false;

async function folder(label: string) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "team-merge-" + label + "-")));
  temporary.push(path);
  return path;
}

async function write(root: string, files: Record<string, string | Buffer>) {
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
const binary = (mark: number) => Buffer.from([0, 1, 2, mark]);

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
      if (uncollectable) throw new Error("Guest refused: the results could not be read");
      const writer = await resultWriter(into, ...sources);
      for await (const frame of await sourceFrames(work)) await writer.add(frame);
      await writer.finish();
      return writer.links;
    },
    close: async () => {},
  } as unknown as Guest;
}

async function open(home: string) {
  host = {
    homeDir: home,
    workspaces: {
      allWorkspaces: () => [{ id: "ws-1", name: "repo", cwd: repo, createdAt: NOW, updatedAt: NOW }],
      settled: async () => {},
    },
    chats: {
      list: () => [], read: async () => null, isBusy: () => false, isArchived: () => false,
      waitForIdle: async () => {}, activeTurn: () => null, setArchived: async () => true,
    },
    automations: async () => [],
    setups: () => [],
    publish: async (_share, run) => { nudged.push(run); },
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

let home: string;
let templateRepo: string;

beforeAll(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  try {
    templateRepo = await realpath(await mkdtemp(join(tmpdir(), "team-merge-template-")));
    await write(templateRepo, {
      "src/app.ts": five(), "src/other.ts": "other\n", "notes.txt": "notes\n", "logo.bin": binary(1),
      ".gitignore": "*.log\n", ".env": "SECRET=1\n",
    });
    git(templateRepo, "init", "-q");
    git(templateRepo, "add", "--", "src", "notes.txt", "logo.bin", ".gitignore");
    git(templateRepo, "commit", "-q", "-m", "start");
  } finally {
    vi.unstubAllEnvs();
  }
});

afterAll(async () => {
  if (templateRepo) await rm(templateRepo, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", await folder("config"));
  home = await folder("home");
  repo = await folder("repo");
  await cp(templateRepo, repo, { recursive: true });
  await open(home);
  const preview = await sharing!.preview("ws-1");
  share = await sharing!.startShare("ws-1", preview.preview);
  owner = (await actorFor(share, "host"))!;
  member = await admit("device-b", "Sam");
  other = await admit("device-c", "Kim");
});

afterEach(async () => {
  await sharing?.close();
  sharing = undefined;
  scripts.clear();
  hooks.surveyed = undefined;
  hooks.exact = false;
  hooks.twin = undefined;
  [nudged, uncollectable] = [[], false];
  vi.unstubAllEnvs();
  while (temporary.length) await rm(temporary.pop()!, { recursive: true, force: true });
});

const record = () => transact(share, (state) => structuredClone(state));
const runOf = async (id: string) => (await record()).runs!.find((run) => run.id === id)!;
const entryOf = async (id: string) => (await record()).publications.find((entry) => entry.run === id);
const queue = async () => publicationQueue(await record());
const ended = (id: string) => vi.waitUntil(async () => {
  const run = await runOf(id);
  return run.reported && run;
}, { interval: 10 });
const fileEvents = async (id: string) => (await history(owner, 0)).flatMap((event) => {
  expect(TeamEventSchema.safeParse(event).success).toBe(true);
  return event.type === "file" && "run" in event.body && event.body.run === id ? [event.body] : [];
});

/** Asks for one change and leaves it going until `finish` is called. */
async function begin(actor: Actor, change: (work: string) => Promise<unknown>) {
  const prompt = "job-" + ++requests;
  let finish = () => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  let wrote = () => {};
  const written = new Promise<void>((resolve) => { wrote = resolve; });
  scripts.set(prompt, async (work) => {
    await change(work);
    wrote();
    await held;
  });
  const run = await accept(actor, {
    version: 1, share, request: "req-" + ++requests, action: "send",
    body: { tree: "ws-1", chat: null, provider: "codex", text: prompt, mode: "auto" },
  });
  await written;
  return { run, finish: async () => { finish(); await ended(run); return run; } };
}

const done = async (actor: Actor, change: (work: string) => Promise<unknown>) => (await begin(actor, change)).finish();
const edit = (files: Record<string, string | Buffer>) => (work: string) => write(work, files);

const resolving = (actor: Actor, change: string, revision: number, resolution: "retry" | "discard"): TeamRequest => ({
  version: 1, share, request: "req-" + ++requests, action: "resolve",
  body: { tree: "ws-1", change, revision, resolution },
});
const ask = (actor: Actor, run: string, revision: number, resolution: "retry" | "discard") =>
  accept(actor, resolving(actor, run, revision, resolution));

/** The collected work as `compare` takes it. */
async function compared(id: string) {
  const kept = (await collected(share, id))!;
  return compare(id, kept.snapshot, { ...kept.snapshot, root: kept.result });
}

/** What stands at a path of the project: its bytes, or nothing. */
const at = (path: string) => readFile(join(repo, path), "utf8").catch(() => undefined);
const isThere = (path: string) => lstat(path).then(() => true, () => false);

/** Everything below a folder, by name. */
async function names(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) found.push(entry.name);
    else found.push(...(await names(join(root, entry.name))).map((name) => entry.name + "/" + name));
  }
  return found.sort();
}

/** What the run's folder holds for publication. */
const kept = async (id: string) => names(join(dirname((await runOf(id)).snapshot!.root), "plan"));

/** The stand-in for publication: writes a ready plan into the project. */
async function publish(id: string) {
  const plan = await prepare(share, id);
  if (!plan) return undefined;
  const { snapshot } = (await collected(share, id))!;
  for (const { path, write: change } of plan.paths) if (change?.type === "delete") await unlink(join(repo, path));
  for (const { path, write: change } of plan.paths) {
    if (change?.type !== "file") continue;
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await copyFile(contentPath(snapshot, change.sha256), join(repo, path));
    await chmod(join(repo, path), change.mode);
  }
  return plan;
}

describe("a batch of changes", () => {
  it("holds all three edits on one conflict", () => {
    expect(batchStatus(["clean", "conflict", "clean"])).toBe("hold");
    expect(batchStatus(["clean", "forbidden"])).toBe("hold");
    expect(batchStatus(["clean", "clean"])).toBe("apply");
  });
});

describe("comparing a finished run with the project", () => {
  it("plans every change by name and writes nothing into the project", async () => {
    const run = await done(member, async (work) => {
      await write(work, { "src/app.ts": five("ONE"), "src/new.ts": "new\n" });
      await unlink(join(work, "notes.txt"));
    });
    expect(await compared(run)).toEqual({
      runId: run, tree: "ws-1", paths: ["notes.txt", "src/app.ts", "src/new.ts"], status: "apply",
    });
    expect([await at("src/app.ts"), await at("src/new.ts"), await at("notes.txt")])
      .toEqual([five(), undefined, "notes\n"]);

    const plan = (await prepare(share, run))!;
    expect(plan).toMatchObject({ run, share, tree: "ws-1", status: "apply", reason: null, conflicts: [] });
    expect(plan.authority).toEqual({ member: member.member, epoch: member.epoch });
    const info = await stat(repo, { bigint: true });
    expect([plan.dev, plan.ino]).toEqual([String(info.dev), String(info.ino)]);
    expect(plan.paths).toEqual([
      { path: "notes.txt", expect: expect.objectContaining({ type: "file" }), write: { type: "delete" } },
      {
        path: "src/app.ts", expect: expect.objectContaining({ type: "file", mode: 0o644 }),
        write: { type: "file", mode: 0o644, sha256: expect.any(String) },
      },
      { path: "src/new.ts", expect: { type: "missing" }, write: expect.objectContaining({ type: "file" }) },
    ]);
    expect(JSON.stringify(plan)).not.toContain(repo);
    expect(JSON.stringify(plan)).not.toContain(home);
    const { snapshot } = (await collected(share, run))!;
    const { authority: _authority, ...saved } = plan;
    expect(JSON.parse(await readFile(join(dirname(snapshot.root), "plan.json"), "utf8"))).toEqual(saved);
    // Comparing is not publishing.
    expect(await queue()).toEqual([run]);
    expect(await fileEvents(run)).toEqual([]);
  });

  it.each([["first asked", 0], ["last asked", 1]])(
    "combines independent edits of one file when the %s finishes first", async (_name, early) => {
      const jobs = [
        await begin(member, edit({ "src/app.ts": five("ONE") })),
        await begin(owner, edit({ "src/app.ts": five("one", "FIVE") })),
      ];
      const order = [await jobs[early]!.finish(), await jobs[1 - early]!.finish()];
      expect(await queue()).toEqual(order);
      await publish(order[0]!);
      await publish(order[1]!);
      expect(await at("src/app.ts")).toBe(five("ONE", "FIVE"));
    });

  it.each([["before", true], ["after", false]])(
    "holds all three files of the run that finishes later, asked %s the other", async (_name, askedFirst) => {
      const one = () => begin(member, edit({ "src/app.ts": five("red") }));
      const blue = { "src/app.ts": five("blue"), "src/other.ts": "blue\n", "src/test.ts": "blue\n" };
      const three = () => begin(owner, edit(blue));
      const jobs = askedFirst ? [await three(), await one()] : [await one(), await three()];
      const [small, large] = askedFirst ? [jobs[1]!, jobs[0]!] : [jobs[0]!, jobs[1]!];
      const first = await small.finish();
      const second = await large.finish();
      await publish(first);
      expect(await publish(second)).toBeUndefined();
      expect([await at("src/app.ts"), await at("src/other.ts"), await at("src/test.ts")])
        .toEqual([five("red"), "other\n", undefined]);

      expect(await runOf(second)).toMatchObject({ held: "conflict" });
      expect(await entryOf(second)).toEqual({ run: second, state: "held", revision: 1, conflicts: ["src/app.ts"] });
      expect(await queue()).not.toContain(second);
      expect(await fileEvents(second)).toEqual([
        { of: "change", tree: "ws-1", change: second, run: second, revision: 1, state: "held", reason: "conflict" },
      ]);
      // Nothing of it is set aside to be written, and the author's result stays as it was.
      expect(await kept(second)).toEqual([]);
      const result = (await collected(share, second))!;
      expect(await readFile(join(result.result, "src/test.ts"), "utf8")).toBe("blue\n");
    });

  type Change = (root: string) => Promise<unknown>;
  const put = (files: Record<string, string | Buffer>): Change => (root) => write(root, files);
  const drop = (path: string): Change => (root) => unlink(join(root, path));

  it.each<[string, Change, Change, "apply" | "hold"]>([
    ["both made the same edit", put({ "notes.txt": "same\n" }), put({ "notes.txt": "same\n" }), "apply"],
    ["both deleted the file", drop("notes.txt"), drop("notes.txt"), "apply"],
    ["both added the same file", put({ "new.txt": "same\n" }), put({ "new.txt": "same\n" }), "apply"],
    ["only the run deleted", drop("notes.txt"), put({ "src/other.ts": "mine\n" }), "apply"],
    ["the run deleted what the owner edited", drop("notes.txt"), put({ "notes.txt": "mine\n" }), "hold"],
    ["the run edited what the owner deleted", put({ "notes.txt": "run\n" }), drop("notes.txt"), "hold"],
    ["both added one name differently", put({ "new.txt": "run\n" }), put({ "new.txt": "mine\n" }), "hold"],
    ["both changed a binary file", put({ "logo.bin": binary(2) }), put({ "logo.bin": binary(3) }), "hold"],
    ["only the run changed a binary file", put({ "logo.bin": binary(2) }), put({ "notes.txt": "m\n" }), "apply"],
    ["both edited the same line", put({ "src/app.ts": five("run") }), put({ "src/app.ts": five("mine") }), "hold"],
    [
      "the owner put a file where the run made a folder",
      put({ "made/inside.txt": "run\n" }), put({ made: "mine\n" }), "hold",
    ],
    [
      "the owner put a link in the file's place", put({ "notes.txt": "run\n" }),
      async (root) => {
        await unlink(join(root, "notes.txt"));
        await symlink("src/other.ts", join(root, "notes.txt"));
      }, "hold",
    ],
    [
      "the owner renamed the file in case only", put({ "notes.txt": "run\n" }),
      (root) => rename(join(root, "notes.txt"), join(root, "Notes.txt")), "hold",
    ],
    [
      "the owner renamed in case only what the run deleted", drop("notes.txt"),
      (root) => rename(join(root, "notes.txt"), join(root, "Notes.txt")), "hold",
    ],
    ["the owner made the run's folder under another spelling", put({ "made/a.txt": "run\n" }),
      put({ "Made/b.txt": "mine\n" }), "hold"],
  ])("when %s", async (_name, ran, mine, status) => {
    const run = await done(member, ran);
    await mine(repo);
    const before = await names(repo);
    expect((await compared(run)).status).toBe(status);
    // A comparison changes nothing, whatever it finds.
    expect(await names(repo)).toEqual(before);
  });

  it("writes nothing for a change the owner has already made", async () => {
    const run = await done(member, edit({ "notes.txt": "same\n", "src/other.ts": "run\n" }));
    await write(repo, { "notes.txt": "same\n" });
    const plan = (await prepare(share, run))!;
    expect(plan.paths.map(({ path, write: change }) => [path, change?.type ?? null]))
      .toEqual([["notes.txt", null], ["src/other.ts", "file"]]);
  });

  it("keeps the owner's edit and the run's new execute bit", async () => {
    const run = await done(member, (work) => chmod(join(work, "src/app.ts"), 0o755));
    await write(repo, { "src/app.ts": five("mine") });
    await publish(run);
    expect(await at("src/app.ts")).toBe(five("mine"));
    expect((await stat(join(repo, "src/app.ts"))).mode & 0o777).toBe(0o755);
  });

  it("writes nothing where the project already holds what a merge would give", async () => {
    const run = await done(member, async (work) => {
      await write(work, { "src/app.ts": five("ONE"), "src/other.ts": "run\n" });
      await chmod(join(work, "src/other.ts"), 0o755);
    });
    await write(repo, { "src/app.ts": five("ONE", "FIVE"), "src/other.ts": "run\n" });
    await chmod(join(repo, "src/other.ts"), 0o755);
    expect((await prepare(share, run))!.paths.map(({ write: change }) => change)).toEqual([null, null]);
  });

  it("asks only for the rest when a plan was written in part", async () => {
    const run = await done(member, async (work) => {
      await write(work, { "src/app.ts": five("ONE"), "src/new.ts": "new\n" });
      await unlink(join(work, "notes.txt"));
    });
    await write(repo, { "src/app.ts": five("one", "FIVE") });
    const { paths } = (await prepare(share, run))!;
    const { snapshot } = (await collected(share, run))!;
    const merged = paths.find(({ path }) => path === "src/app.ts")!.write as { sha256: string };
    // As a daemon that died in the middle would leave it.
    await copyFile(contentPath(snapshot, merged.sha256), join(repo, "src/app.ts"));
    await unlink(join(repo, "notes.txt"));
    expect((await prepare(share, run))!.paths.map(({ path, write: change }) => [path, change?.type ?? null]))
      .toEqual([["notes.txt", null], ["src/app.ts", null], ["src/new.ts", "file"]]);
  });

  it("deletes a link only while it still says what it said", async () => {
    await symlink("notes.txt", join(repo, "alias"));
    const run = await done(member, (work) => unlink(join(work, "alias")));
    expect((await prepare(share, run))!.paths).toEqual([
      { path: "alias", expect: { type: "link", original: "notes.txt" }, write: { type: "delete" } },
    ]);
    await unlink(join(repo, "alias"));
    await symlink("src/other.ts", join(repo, "alias"));
    expect((await compared(run)).status).toBe("hold");
  });

  it("merges a marked text with its line endings kept byte for byte", async () => {
    const text = (first: string, last: string) => "\ufeff" + [first, "two", "three", "four", last].join("\r\n");
    await write(repo, { "win.txt": text("one", "five") });
    const run = await done(member, edit({ "win.txt": text("ONE", "five") }));
    await write(repo, { "win.txt": text("one", "FIVE") });
    await publish(run);
    expect(await readFile(join(repo, "win.txt"))).toEqual(Buffer.from(text("ONE", "FIVE")));
  });

  it("holds a case-only rename until the owner has made it", async () => {
    const run = await done(member, (work) => rename(join(work, "notes.txt"), join(work, "Notes.txt")));
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    await rename(join(repo, "notes.txt"), join(repo, "Notes.txt"));
    await ask(member, run, 1, "retry");
    expect((await prepare(share, run))!.paths.map(({ write: change }) => change)).toEqual([null, null]);
  });

  it("is not taken from another folder put in the tree's place", async () => {
    const run = await done(member, edit({ "notes.txt": "run\n" }));
    await rename(repo, repo + "-old");
    temporary.push(repo + "-old");
    await mkdir(repo);
    await expect(compared(run)).rejects.toMatchObject({ code: expect.stringMatching(/stale|not_found/) });
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    expect(await readdir(repo)).toEqual([]);
  });

  it("is made only from the run's own copies", async () => {
    const one = await done(member, edit({ "notes.txt": "one\n" }));
    const two = await done(member, edit({ "notes.txt": "two\n" }));
    const [a, b] = [(await collected(share, one))!, (await collected(share, two))!];
    for (const [run, base, root] of [[one, b, b.result], [one, a, b.result], ["run-unknown", a, a.result]] as const) {
      await expect(compare(run, base.snapshot, { ...base.snapshot, root }))
        .rejects.toMatchObject({ code: "not_found" });
    }
  });
});

describe("files of several megabytes", () => {
  /** Over 5 MB of numbered lines, so that characters of several bytes fall across any read. */
  const big = (first: string, last: string) => Buffer.from(
    [first, ...Array.from({ length: 500_000 }, (_, at) => "\u20ac " + at), last, ""].join("\n"),
  );
  /** As `big`, with one byte at the very end that no text has. */
  const notText = (byte: number) => (first: string, last: string) =>
    Buffer.concat([big(first, last), Buffer.from([byte])]);

  async function changedOnBoth(path: string, was: Buffer, made: Buffer, now: Buffer) {
    await write(repo, { [path]: was });
    const run = await done(member, edit({ [path]: made }));
    await write(repo, { [path]: now });
    return run;
  }

  it("merges text whose edits are apart", async () => {
    const run = await changedOnBoth("big.txt", big("one", "five"), big("ONE", "five"), big("one", "FIVE"));
    expect(await publish(run)).toMatchObject({ status: "apply" });
    expect((await readFile(join(repo, "big.txt"))).equals(big("ONE", "FIVE"))).toBe(true);
  });

  it("holds text whose edits meet", async () => {
    const run = await changedOnBoth("big.txt", big("one", "five"), big("ONE", "five"), big("MINE", "five"));
    expect((await compared(run)).status).toBe("hold");
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "conflict" });
    expect((await readFile(join(repo, "big.txt"))).equals(big("MINE", "five"))).toBe(true);
  });

  // Git looks only at the start of a file to call it binary, and would merge these.
  it.each([["a zero byte", 0], ["a byte no encoding has", 0xff]])(
    "holds a binary changed on both sides, told by %s at its end", async (_what, byte) => {
      const file = notText(byte);
      const run = await changedOnBoth("big.bin", file("one", "five"), file("ONE", "five"), file("one", "FIVE"));
      expect(await prepare(share, run)).toBeUndefined();
      expect(await runOf(run)).toMatchObject({ held: "conflict" });
      expect((await heldChange(member, run)).files.map((change) => change.path)).toEqual(["big.bin"]);
    },
  );
});

describe("what decides a merge", () => {
  const changedApart = async () => {
    const run = await done(member, edit({ "src/app.ts": five("ONE") }));
    await write(repo, { "src/app.ts": five("one", "FIVE") });
    return run;
  };

  it("is not a merge driver or an attribute of the workspace", async () => {
    const marker = join(await folder("marker"), "ran");
    git(repo, "config", "merge.evil.driver", `touch '${marker}'`);
    git(repo, "config", "merge.default", "evil");
    await write(repo, { ".gitattributes": "*.ts merge=evil\n" });
    const run = await changedApart();
    await publish(run);
    expect(await at("src/app.ts")).toBe(five("ONE", "FIVE"));
    expect(await isThere(marker)).toBe(false);
  });

  it("is not a setting of a repository that holds the daemon's own folders", async () => {
    const run = await changedApart();
    git(home, "init", "-q");
    git(home, "config", "merge.conflictstyle", "no-such-style");
    await publish(run);
    expect(await at("src/app.ts")).toBe(five("ONE", "FIVE"));
  });
});

describe("new names that only some volumes keep apart", () => {
  it.each<[string, string[], string[]]>([
    ["a file and a folder", ["Foo", "foo/x"], ["Foo", "foo/x"]],
    ["two folders", ["New/a", "new/b"], ["New/a", "new/b"]],
    ["folders deeper down", ["src/Sub/a", "src/sub/b", "src/c"], ["src/Sub/a", "src/sub/b"]],
    ["two files", ["a.txt", "A.txt", "b.txt"], ["A.txt", "a.txt"]],
    ["two unicode forms", ["caf\u00e9/a", "cafe\u0301/b"], ["cafe\u0301/b", "caf\u00e9/a"]],
    ["one name as a file and a folder", ["foo", "foo/x"], ["foo", "foo/x"]],
    ["nothing that meets", ["New/a", "New/b", "New/c/d", "other"], []],
  ])("tells %s", (_what, paths, clashing) => {
    expect([...clashingNames(paths)].sort()).toEqual([...clashing].sort());
    expect([...clashingNames([...paths].reverse())].sort()).toEqual([...clashing].sort());
  });

  it.runIf(caseSensitive)("writes two files the project already keeps apart", async () => {
    await write(repo, { "Both/a": "one\n", "both/b": "two\n" });
    const run = await done(member, edit({ "Both/a": "ONE\n", "both/b": "TWO\n" }));
    await publish(run);
    expect([await at("Both/a"), await at("both/b")]).toEqual(["ONE\n", "TWO\n"]);
  });

  // Only a volume that keeps them apart can hold what such a run leaves.
  it.runIf(caseSensitive).each<[string, string[]]>([
    ["a file and a folder", ["Foo", "foo/x"]],
    ["two folders", ["New/a", "new/b"]],
  ])("holds the whole run for %s", async (_what, paths) => {
    const run = await done(member, edit({ "notes.txt": "run\n", ...Object.fromEntries(paths.map((path) => [path, "new\n"])) }));
    expect((await compared(run)).status).toBe("hold");
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    expect(await at("notes.txt")).toBe("notes\n");
  });
});

describe("what is shared, at the time of comparing", () => {
  it("holds what the owner has since excluded, and keeps none of it for publication", async () => {
    const run = await done(member, edit({ "notes.txt": "run\n", "src/other.ts": "run\n" }));
    await write(repo, { ".gomsoonignore": "notes.txt\n" });
    expect((await compared(run)).status).toBe("hold");
    expect(await kept(run)).toEqual([]);
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    const shown = await heldChange(member, run);
    expect(shown.files).toEqual([{ path: "src/other.ts", change: "modified" }]);
    expect(TeamResponseSchema.safeParse(
      { version: 1, share, request: "r", type: "held", body: { ...shown, next: null } }).success)
      .toBe(true);
  });

  it("names to members only what the protocol can carry", async () => {
    const run = await done(member, edit({ "odd\\name.txt": "run\n", "notes.txt": "run\n" }));
    expect(await runOf(run)).toMatchObject({ held: "unsupported" });
    const shown = await heldChange(member, run);
    expect(shown.files).toEqual([{ path: "notes.txt", change: "modified" }]);
    expect(TeamResponseSchema.safeParse(
      { version: 1, share, request: "r", type: "held", body: { ...shown, next: null } }).success)
      .toBe(true);
  });

  it("takes an ignored file only once the owner has let it through", async () => {
    const run = await done(member, edit({ "debug.log": "run\n" }));
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    await ask(member, run, 0, "retry");
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    expect((await record()).fileGrants).toBeUndefined();

    await grantFile(owner, { op: "grant", tree: "ws-1", path: "debug.log", policy: 0 });
    // Letting the file through asks nothing by itself.
    expect(await queue()).toEqual([]);
    await ask(member, run, 1, "retry");
    expect(await queue()).toEqual([run]);
    await publish(run);
    expect(await at("debug.log")).toBe("run\n");
  });

  it("takes a rules file only once the owner has made that change on the host", async () => {
    const run = await done(member, edit({ ".gitignore": "*.tmp\n", "notes.txt": "run\n" }));
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    await ask(owner, run, 0, "retry");
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    await write(repo, { ".gitignore": "*.tmp\n" });
    await ask(owner, run, 1, "retry");
    const plan = (await prepare(share, run))!;
    expect(plan.paths.map(({ path, write: change }) => [path, change?.type ?? null]))
      .toEqual([[".gitignore", null], ["notes.txt", "file"]]);
  });

  it("never says whether a guess at a protected file is right", async () => {
    const run = await done(member, edit({ ".env": "SECRET=1\n", "notes.txt": "run\n" }));
    await ask(member, run, 0, "retry");
    expect(await runOf(run)).toMatchObject({ held: "excluded" });
    expect((await heldChange(owner, run)).files).toEqual([{ path: "notes.txt", change: "modified" }]);
    expect(await kept(run)).toEqual([]);
  });
});

describe("a change that is held", () => {
  /** A member's run that conflicts with what the owner did meanwhile. */
  async function conflicted(actor = member) {
    const run = await done(actor, edit({ "notes.txt": "run\n" }));
    await write(repo, { "notes.txt": "mine\n" });
    expect(await prepare(share, run)).toBeUndefined();
    return run;
  }

  it("is for its requester or the owner to see and act on", async () => {
    const run = await conflicted();
    await expect(heldChange(other, run)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(ask(other, run, 1, "retry")).rejects.toMatchObject({ code: "not_allowed" });
    await expect(ask(other, run, 1, "discard")).rejects.toMatchObject({ code: "not_allowed" });
    for (const actor of [member, owner]) {
      expect(await heldChange(actor, run)).toEqual({
        tree: "ws-1", change: run, revision: 1, reason: "conflict",
        files: [{ path: "notes.txt", change: "modified" }],
      });
    }
    // An ID of one share names nothing in another.
    await expect(resolveHeld({ ...owner, share: "share-other" }, run, "discard", { request: "r", revision: 1 }))
      .rejects.toMatchObject({ code: "not_found" });
  });

  it("is judged afresh on each ask, and is ready only once nothing is in the way", async () => {
    const run = await conflicted();
    // Its completion was passed on before anything had been compared.
    nudged = [];
    await ask(member, run, 1, "retry");
    expect(await entryOf(run)).toEqual({ run, state: "held", revision: 2, conflicts: ["notes.txt"] });
    await expect(ask(member, run, 1, "retry")).rejects.toMatchObject({ code: "stale" });

    expect(nudged).toEqual([]);
    await write(repo, { "notes.txt": "notes\n" });
    await ask(member, run, 2, "retry");
    expect(nudged).toEqual([run]);
    expect(await entryOf(run)).toEqual({
      run, state: "ready", revision: 3, by: { member: member.member, epoch: member.epoch },
    });
    expect((await runOf(run)).held).toBeNull();
    expect(await queue()).toEqual([run]);
    expect(await at("notes.txt")).toBe("notes\n");
    // Nothing says it was applied until something has applied it.
    expect((await fileEvents(run)).map((event) => [event.state, event.revision])).toEqual([["held", 1], ["held", 2]]);
    expect((await compared(run)).status).toBe("apply");
  });

  it("is held again when the project changes between the ask and publication", async () => {
    const run = await conflicted();
    await write(repo, { "notes.txt": "notes\n" });
    await ask(member, run, 1, "retry");
    await write(repo, { "notes.txt": "again\n" });
    expect(await prepare(share, run)).toBeUndefined();
    expect(await entryOf(run)).toEqual({ run, state: "held", revision: 3, conflicts: ["notes.txt"] });
    expect(await queue()).toEqual([]);
  });

  it("counts two asks of one version once, and one ask sent twice once", async () => {
    const run = await conflicted();
    const settled = await Promise.allSettled([ask(member, run, 1, "retry"), ask(owner, run, 1, "retry")]);
    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await entryOf(run)).toMatchObject({ revision: 2 });

    const request = resolving(member, run, 2, "retry");
    expect(await Promise.all([accept(member, request), accept(member, request)])).toEqual([run, run]);
    expect(await accept(member, request)).toBe(run);
    expect(await entryOf(run)).toMatchObject({ revision: 3 });
    await expect(accept(member, { ...request, body: { ...request.body, resolution: "discard" } } as TeamRequest))
      .rejects.toMatchObject({ code: "invalid" });
    expect(await fileEvents(run)).toHaveLength(3);
  });

  it("is safe to decide without the coordinator's gate", async () => {
    const run = await conflicted();
    await write(repo, { "notes.txt": "notes\n" });
    const settled = await Promise.allSettled([
      resolveHeld(member, run, "retry", { request: "direct-1", revision: 1 }),
      resolveHeld(owner, run, "discard", { request: "direct-2", revision: 1 }),
    ]);
    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await entryOf(run)).toMatchObject({ revision: 2 });
  });

  it("stays until it is discarded, which takes its copies for good", async () => {
    const run = await conflicted();
    const { snapshot } = (await collected(share, run))!;
    await expect(ask(member, run, 0, "discard")).rejects.toMatchObject({ code: "stale" });
    expect(await isThere(snapshot.root)).toBe(true);

    const request = resolving(member, run, 1, "discard");
    await accept(member, request);
    expect(await entryOf(run)).toEqual({ run, state: "discarded", revision: 2 });
    expect(await isThere(dirname(snapshot.root))).toBe(false);
    expect(await collected(share, run)).toBeUndefined();
    expect((await fileEvents(run)).at(-1)).toEqual(
      { of: "change", tree: "ws-1", change: run, run, revision: 2, state: "discarded" },
    );
    expect(await accept(member, request)).toBe(run);
    await expect(ask(member, run, 2, "retry")).rejects.toMatchObject({ code: "stale" });
    await expect(heldChange(owner, run)).rejects.toMatchObject({ code: "stale" });
    expect(await at("notes.txt")).toBe("mine\n");
  });

  it("can only be thrown away when not all of the work was collected", async () => {
    uncollectable = true;
    const run = await done(member, edit({ "notes.txt": "run\n" }));
    const { snapshot } = (await runOf(run));
    expect(await runOf(run)).toMatchObject({ held: "unsupported", collected: false });
    expect((await heldChange(member, run)).files).toEqual([]);
    await expect(ask(member, run, 0, "retry")).rejects.toMatchObject({ code: "unsupported" });

    await ask(member, run, 0, "discard");
    // The VM that still has the work was staged from these, so they outlast it.
    expect(await isThere(snapshot!.root)).toBe(true);
    await sharing!.close();
    await open(home);
    await vi.waitUntil(async () => !(await isThere(dirname(snapshot!.root))), { interval: 10 });
  });

  it.each(["still a member", "removed"])(
    "is found again when a daemon died before recording that it collected it, its requester %s", async (standing) => {
      uncollectable = true;
      const run = await done(member, edit({ "notes.txt": "run\n" }));
      expect(await runOf(run)).toMatchObject({ collected: false, reported: true });
      if (standing === "removed") await removeMember(owner, member.member);
      uncollectable = false;
      // Stopping collects the work at last; the record is then put back as it
      // was, which is what is left when the daemon dies before writing it.
      await sharing!.close();
      await open(home);
      const before = await runOf(run);
      expect(before.collected).toBe(true);
      await transact(share, (state) => void (state.runs!.find((found) => found.id === run)!.collected = false));
      await sharing!.close();
      await open(home);

      await vi.waitUntil(async () => (await runOf(run)).collected, { interval: 10 });
      expect(await runOf(run)).toEqual(before);
      await ask(owner, run, 0, "retry");
      await publish(run);
      expect(await at("notes.txt")).toBe("run\n");
    },
  );

  it("is still listed, with its work, after sharing has ended", async () => {
    const held = await conflicted();
    const discarded = await done(member, edit({ "src/other.ts": "run\n" }));
    await write(repo, { "src/other.ts": "mine\n" });
    await prepare(share, discarded);
    await ask(member, discarded, 1, "discard");
    await endShare(owner);
    expect(heldRuns(await record())).toEqual([held]);
    const kept = (await collected(share, held))!;
    expect(await readFile(join(kept.result, "notes.txt"), "utf8")).toBe("run\n");
    await expect(prepare(share, held)).resolves.toBeUndefined();
    await expect(heldChange(owner, held)).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("is named under the tree its run belongs to", async () => {
    const run = await conflicted();
    const request = resolving(member, run, 1, "discard");
    await expect(accept(member, { ...request, body: { ...request.body, tree: "ws-2" } } as TeamRequest))
      .rejects.toMatchObject({ code: "not_found" });
    expect(await entryOf(run)).toMatchObject({ state: "held" });
  });

  it("keeps what was decided across a restart", async () => {
    const ready = await conflicted();
    await write(repo, { "notes.txt": "notes\n" });
    const request = resolving(member, ready, 1, "retry");
    await accept(member, request);
    const gone = await done(member, edit({ "src/other.ts": "run\n" }));
    await write(repo, { "src/other.ts": "mine\n" });
    await prepare(share, gone);
    await ask(member, gone, 1, "discard");

    await sharing!.close();
    await open(home);
    expect(await accept(member, request)).toBe(ready);
    expect(await entryOf(ready)).toMatchObject({ state: "ready", revision: 2 });
    expect(await entryOf(gone)).toMatchObject({ state: "discarded" });
    expect(await queue()).toEqual([ready]);
    expect(await publish(ready)).toMatchObject({ status: "apply" });
    expect(await at("notes.txt")).toBe("run\n");
  });

  it("is recorded by deciding, not by comparing", async () => {
    const run = await done(member, edit({ "notes.txt": "run\n" }));
    await write(repo, { "notes.txt": "mine\n" });
    expect((await compared(run)).status).toBe("hold");
    expect(await entryOf(run)).toBeUndefined();
    expect((await runOf(run)).held).toBeNull();
    expect(await fileEvents(run)).toEqual([]);
    await prepare(share, run);
    expect(await fileEvents(run)).toHaveLength(1);
  });

  it("is told to members at the next chance when decided outside the coordinator", async () => {
    const run = await conflicted();
    await resolveHeld(member, run, "discard", { request: "direct", revision: 1 });
    expect((await record()).untold).toHaveLength(1);
    await sharing!.close();
    await open(home);
    await ask(member, run, 1, "discard").catch(() => {});
    expect((await fileEvents(run)).map((event) => event.state)).toEqual(["held", "discarded"]);
  });
});

describe("a result its requester may no longer take back", () => {
  it("waits for the owner once its requester has been removed", async () => {
    const run = await done(member, edit({ "notes.txt": "run\n" }));
    await removeMember(owner, member.member);
    expect((await compared(run)).status).toBe("hold");
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "requester_removed" });

    for (const actor of [member, other]) {
      await expect(heldChange(actor, run)).rejects.toMatchObject({ code: "not_allowed" });
      await expect(ask(actor, run, 1, "retry")).rejects.toMatchObject({ code: "not_allowed" });
    }
    expect((await heldChange(owner, run)).files).toEqual([{ path: "notes.txt", change: "modified" }]);
    await ask(owner, run, 1, "retry");
    // It now depends on the owner's access, which whatever publishes has to check as it writes.
    expect((await publish(run))!.authority).toEqual({ member: owner.member, epoch: owner.epoch });
    expect(await at("notes.txt")).toBe("run\n");
  });

  it("is not taken on the word of someone removed after asking", async () => {
    const run = await done(member, edit({ "notes.txt": "run\n" }));
    await write(repo, { "notes.txt": "mine\n" });
    await prepare(share, run);
    await write(repo, { "notes.txt": "notes\n" });
    await ask(member, run, 1, "retry");
    await removeMember(owner, member.member);
    expect(await prepare(share, run)).toBeUndefined();
    expect(await runOf(run)).toMatchObject({ held: "requester_removed" });
    expect(await at("notes.txt")).toBe("notes\n");
  });

  type Job = Awaited<ReturnType<typeof begin>>;
  it.each<[string, string, (job: Job) => Promise<unknown>]>([
    ["stopped", "cancelled", (job) => accept(member, {
      version: 1, share, request: "req-" + ++requests, action: "cancel", body: { run: job.run },
    })],
    ["stopped with its chat", "cancelled", async (job) => {
      const chat = (await runOf(job.run)).chat;
      const request = () => ({
        version: 1 as const, share, request: "req-" + ++requests, action: "archive" as const,
        body: { tree: "ws-1", chat },
      });
      const listed = await archive(member, request()) as { confirmation: string };
      const confirmed = request();
      await archive(member, { ...confirmed, body: { ...confirmed.body, confirmation: listed.confirmation } });
    }],
  ])("keeps the work of a run that was %s apart until someone asks for it", async (_name, state, stop) => {
    const job = await begin(member, edit({ "notes.txt": "partial\n" }));
    await stop(job);
    const run = await job.finish();
    expect(await runOf(run)).toMatchObject({ state, held: "interrupted" });
    expect((await compared(run)).status).toBe("hold");
    expect(await prepare(share, run)).toBeUndefined();
    expect(await queue()).toEqual([]);
    expect(await entryOf(run)).toBeUndefined();

    await ask(member, run, 0, "retry");
    expect(await queue()).toEqual([run]);
    await publish(run);
    expect(await at("notes.txt")).toBe("partial\n");
  });

  it("is the owner's to take when its requester was removed while it ran", async () => {
    const job = await begin(member, edit({ "notes.txt": "partial\n" }));
    const removing = removeMember(owner, member.member);
    const run = await job.finish();
    await removing;
    expect(await runOf(run)).toMatchObject({ held: "requester_removed" });
    await ask(owner, run, 0, "retry");
    await publish(run);
    expect(await at("notes.txt")).toBe("partial\n");
  });
});

describe("whether the files a conversation used have changed", () => {
  it("gives a new identifier only for a change to those files", async () => {
    const used = ["src/app.ts", "notes.txt", ".env", "debug.log"];
    const first = await relatedVersion(member, "ws-1", used);
    expect(first).toEqual(expect.any(String));
    await write(repo, { "src/other.ts": "elsewhere\n", "new.txt": "new\n" });
    // What is not shared says nothing, so that the identifier cannot be used to watch it.
    await write(repo, { ".env": "SECRET=2\n", "debug.log": "local\n" });
    expect(await relatedVersion(member, "ws-1", [...used].reverse())).toBe(first);

    await write(repo, { "src/app.ts": five("changed") });
    const second = await relatedVersion(member, "ws-1", used);
    expect(second).not.toBe(first);
    await unlink(join(repo, "notes.txt"));
    expect(await relatedVersion(member, "ws-1", used)).not.toBe(second);
  });

  it("is nothing without files, and is refused without access to that tree", async () => {
    expect(await relatedVersion(member, "ws-1", [])).toBeNull();
    await expect(relatedVersion(member, "ws-2", ["notes.txt"])).rejects.toMatchObject({ code: "not_found" });
    await expect(relatedVersion({ ...member, share: "share-other" }, "ws-1", ["notes.txt"]))
      .rejects.toMatchObject({ code: "not_found" });
    await removeMember(owner, member.member);
    await expect(relatedVersion(member, "ws-1", ["notes.txt"])).rejects.toMatchObject({ code: "not_allowed" });
  });
});

describe("the content of a held change", () => {
  async function conflicted(files: Record<string, string | Buffer> = {}) {
    const run = await done(member, edit({ "notes.txt": "run\n", ...files }));
    await write(repo, { "notes.txt": "mine\n" });
    expect(await prepare(share, run)).toBeUndefined();
    return run;
  }
  async function all(opening: Promise<Download>) {
    const parts: Uint8Array[] = [];
    for await (const part of (await opening).chunks()) parts.push(part);
    return Buffer.concat(parts).toString();
  }
  const read = (actor: Actor, run: string, path = "notes.txt", revision = 1, tree = "ws-1") =>
    all(openHeld(actor, tree, run, revision, path));
  /** The first part of a three-part file is already handed over. */
  async function started() {
    const run = await conflicted({ "big.txt": "x".repeat(600 * 1024) });
    const parts = (await openHeld(member, "ws-1", run, 1, "big.txt")).chunks()[Symbol.asyncIterator]();
    expect((await parts.next()).done).toBe(false);
    return { run, parts };
  }

  it("is given to its requester and the owner as the run left it, and to nobody else", async () => {
    const run = await conflicted();
    for (const actor of [member, owner]) expect(await read(actor, run)).toBe("run\n");
    await expect(read(other, run)).rejects.toMatchObject({ code: "not_allowed" });
    expect(await at("notes.txt")).toBe("mine\n");
  });

  it("is given only for the version, tree and files that were shown", async () => {
    const run = await conflicted();
    await expect(read(member, run, "notes.txt", 0)).rejects.toMatchObject({ code: "stale" });
    await expect(read(member, run, "notes.txt", 1, "ws-2")).rejects.toMatchObject({ code: "not_found" });
    for (const path of ["src/app.ts", ".env", "missing.txt", "../notes.txt"]) {
      await expect(read(member, run, path), path).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("is not given when the rules change while the project is being looked at", async () => {
    const run = await conflicted();
    hooks.surveyed = () => write(repo, { ".gomsoonignore": "notes.txt\n" });
    await expect(read(member, run)).rejects.toMatchObject({ code: "stale" });
  });

  it("is not given when a rules file in other letters appears on a volume that tells case apart", async () => {
    const run = await conflicted();
    hooks.exact = true;
    hooks.surveyed = () => write(repo, { ".GOMSOONIGNORE": "notes.txt\n" });
    await expect(read(member, run)).rejects.toMatchObject({ code: "stale" });
  });

  it("stops before the next part when such a rules file appears on the way", async () => {
    const { parts } = await started();
    hooks.exact = true;
    await write(repo, { ".GOMSOONIGNORE": "big.txt\n" });
    await expect(parts.next()).rejects.toMatchObject({ code: "stale" });
  });

  it.each([false, true])("is not given where two spellings of a rules file stand, listed first: %s", async (first) => {
    const run = await conflicted();
    await write(repo, { ".gomsoonignore": "other\n" });
    hooks.twin = { folder: repo, first };
    // The review of the held change cannot be made at all.
    await expect(read(member, run)).rejects.toMatchObject({ code: "unavailable" });
    expect(await heldChange(member, run)).toMatchObject({ unlisted: true, files: [] });
  });

  it.each([false, true])("is not given when a second spelling appears after the review, listed first: %s",
    async (first) => {
      const run = await conflicted();
      await write(repo, { ".gomsoonignore": "other\n" });
      hooks.surveyed = async () => { hooks.twin = { folder: repo, first }; };
      await expect(read(member, run)).rejects.toMatchObject({ code: "unsupported" });
    });

  it.each([false, true])("stops before the next part when a second spelling appears, listed first: %s",
    async (first) => {
      await write(repo, { ".gomsoonignore": "other\n" });
      const { parts } = await started();
      hooks.twin = { folder: repo, first };
      await expect(parts.next()).rejects.toMatchObject({ code: "unsupported" });
    });

  it("is not given for a file that is not shared now, or that the run deleted", async () => {
    const run = await done(member, async (work) => {
      await write(work, { "notes.txt": "run\n", "src/other.ts": "run\n" });
      await unlink(join(work, "src/app.ts"));
    });
    await write(repo, { ".gomsoonignore": "notes.txt\n" });
    expect(await prepare(share, run)).toBeUndefined();
    await expect(read(member, run)).rejects.toMatchObject({ code: "not_found" });
    await expect(read(owner, run)).rejects.toMatchObject({ code: "not_found" });
    await expect(read(member, run, "src/app.ts")).rejects.toMatchObject({ code: "not_found" });
    expect(await read(member, run, "src/other.ts")).toBe("run\n");
  });

  it.each([
    ["the requester is removed", "not_allowed", async () => { await removeMember(owner, member.member); }],
    ["the change is thrown away", "stale", async (run: string) => { await ask(owner, run, 1, "discard"); }],
    ["the file is excluded", "stale", async () => { await write(repo, { ".gomsoonignore": "big.txt\n" }); }],
    ["the host user's own exclusions cover the file", "stale", async () => {
      await write(process.env["XDG_CONFIG_HOME"]!, { "git/ignore": "big.txt\n" });
    }],
  ] as const)("stops between parts when %s", async (_what, code, change) => {
    const { run, parts } = await started();
    await change(run);
    await expect(parts.next()).rejects.toMatchObject({ code });
  });

  it("says when it cannot tell which names are shared, instead of listing none", async () => {
    const run = await conflicted();
    expect((await heldChange(member, run)).unlisted).toBeUndefined();
    await rename(repo, repo + "-away");
    try {
      expect(await heldChange(member, run)).toMatchObject({ files: [], unlisted: true });
    } finally {
      await rename(repo + "-away", repo);
    }
  });

  it("pages a long list instead of cutting it off", async () => {
    const many = Object.fromEntries(Array.from({ length: 2_001 }, (_, n) =>
      [`many/f${String(n).padStart(4, "0")}.txt`, "x\n"]));
    const job = await begin(member, edit({ "notes.txt": "run\n", ...many }));
    // Collecting this many files takes longer than the usual wait.
    job.finish().catch(() => {});
    const run = job.run;
    for (let n = 0; n < 600 && !(await runOf(run)).reported; n++) await new Promise((next) => setTimeout(next, 50));
    await write(repo, { "notes.txt": "mine\n" });
    expect(await prepare(share, run)).toBeUndefined();
    const desk = ownerDesk({} as Parameters<typeof ownerDesk>[0]);
    const page = async (cursor?: string) => (await desk.request({
      version: 1, share, request: "held-" + ++requests, action: "held",
      body: { tree: "ws-1", change: run, ...(cursor ? { cursor } : {}) },
    }))[0] as { type: string; body: { files: { path: string }[]; next: string | null } };
    const first = await page();
    expect(first.body.files).toHaveLength(2_000);
    expect(first.body.next).toBe(first.body.files.at(-1)!.path);
    const rest = await page(first.body.next!);
    expect(rest.body.files.map((file) => file.path)).toEqual(["many/f2000.txt", "notes.txt"]);
    expect(rest.body.next).toBeNull();
  }, 60_000);

  it("is opened for the owner's own window under the same checks, also after sharing ended", async () => {
    const run = await conflicted();
    const desk = ownerDesk({} as Parameters<typeof ownerDesk>[0]);
    const held = { tree: "ws-1", change: run, revision: 1, path: "notes.txt" };
    expect(await all(desk.file(share, "heldFile", held))).toBe("run\n");
    expect(await all(desk.file(share, "download", { tree: "ws-1", path: "notes.txt" }))).toBe("mine\n");
    await expect(desk.file(share, "download", { tree: "ws-1", path: ".env" })).rejects.toMatchObject({ code: "not_found" });
    await expect(desk.file(share, "download", { tree: "ws-1" })).rejects.toMatchObject({ code: "invalid" });
    await expect(desk.file(share, "send", {})).rejects.toMatchObject({ code: "invalid" });

    await endShare(owner);
    expect(await all(desk.file(share, "heldFile", held))).toBe("run\n");
    await expect(desk.file(share, "download", { tree: "ws-1", path: "notes.txt" }))
      .rejects.toMatchObject({ code: "not_allowed" });
  });

  it("says after sharing ended too when it cannot read what a result changed", async () => {
    const run = await conflicted();
    await endShare(owner);
    expect((await endedChanges(share))[0]!.unlisted).toBeUndefined();
    await rm((await collected(share, run))!.result, { recursive: true });
    expect(await endedChanges(share)).toMatchObject([{ change: run, files: [], unlisted: true }]);
  });

  it("is left to the owner's own window alone once sharing has ended", async () => {
    const run = await conflicted();
    await expect(openEnded(share, run, 1, "notes.txt")).rejects.toMatchObject({ code: "not_allowed" });
    await endShare(owner);
    expect(await all(openEnded(share, run, 1, "notes.txt"))).toBe("run\n");
    await expect(openEnded(share, run, 0, "notes.txt")).rejects.toMatchObject({ code: "stale" });
    await expect(openEnded(share, run, 1, "src/app.ts")).rejects.toMatchObject({ code: "not_found" });
    for (const actor of [member, owner]) await expect(read(actor, run)).rejects.toMatchObject({ code: "not_allowed" });
  });
});

describe("an approved address", () => {
  it("is not called allowed by a repeat once the approval is gone", async () => {
    const desk = ownerDesk({} as Parameters<typeof ownerDesk>[0]);
    const origin = "https://api.example.com";
    const decide = async (op: "grant" | "withdraw", request: string) => (await desk.request({
      version: 1, share, request, action: "grantOrigin",
      body: op === "grant" ? { op, origin, purpose: "Test data", policy: 0 } : { op, origin, policy: 0 },
    }))[0];
    const stale = { type: "error", body: { code: "stale" } };

    expect(await decide("grant", "grant-1")).toMatchObject({ type: "accepted" });
    expect(await decide("grant", "grant-1")).toMatchObject({ type: "accepted" });
    expect(await desk.destinations(share)).toEqual({ policy: 0, allowed: [origin] });
    expect(await decide("withdraw", "withdraw-1")).toMatchObject({ type: "accepted" });
    expect(await decide("grant", "grant-1")).toMatchObject(stale);
    expect(await desk.destinations(share)).toEqual({ policy: 0, allowed: [] });

    // A restart keeps the record of the request and none of the approvals.
    expect(await decide("grant", "grant-2")).toMatchObject({ type: "accepted" });
    await dropShare(share);
    forgetTeamRequests();
    expect(await decide("grant", "grant-2")).toMatchObject(stale);
    expect(await desk.destinations(share)).toEqual({ policy: 0, allowed: [] });
  });
});
