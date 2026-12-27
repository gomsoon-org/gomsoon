/**
 * What of a shared project is handed out: the list the owner sees, the copies a
 * run works on and the check of what it sends back. Real folders, real git and
 * the real journal, all under private temporary folders.
 */
import { execFileSync } from "node:child_process";
import {
  chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, truncate,
  unlink, writeFile,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Actor } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDownload } from "./download.js";
import { configureTeamFiles, fileScope, grantFile } from "./files.js";
import { resultWriter, sourceFrames } from "./guest-files.js";
import { listAllowed, previewFiles } from "./ignore.js";
import { committed, openTeam, transact } from "./journal.js";
import { closeTeam, createShare, removeMember } from "./roster.js";
import { releaseSnapshot, snapshot, snapshotChanges, type Snapshot } from "./snapshot.js";

const hooks = vi.hoisted(() => ({
  /** Sees every file about to be opened, so that a test can change it first. */
  open: undefined as undefined | ((path: string) => Promise<void>),
  /** Runs once a survey is done with the files, before its caller goes on. */
  surveyed: undefined as undefined | (() => Promise<void>),
  /** Names are looked up as they are spelled. */
  exact: false,
  /** A folder that answers with a second spelling of its rules file, listed before or after the first. */
  twin: undefined as undefined | { folder: string; first: boolean },
}));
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
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const { basename, dirname, join } = await import("node:path");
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
  /** The second spelling is only a name: what is under it is the first one's file. */
  const behind = (path: unknown) => hooks.twin && String(path) === join(hooks.twin.folder, ".GOMSOONIGNORE")
    ? join(hooks.twin.folder, ".gomsoonignore") : path as string;
  const open = async (...args: Parameters<typeof real.open>) => {
    await hooks.open?.(String(args[0]));
    args[0] = behind(args[0]);
    await spelled(args[0]);
    return real.open(...args);
  };
  const lstat = async (...args: Parameters<typeof real.lstat>) => {
    args[0] = behind(args[0]);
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

const temporary: string[] = [];
async function folder(label = "files") {
  const path = await realpath(await mkdtemp(join(tmpdir(), "team-" + label + "-")));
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

/** Every file and link below a folder. */
async function contents(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(parent: string) {
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      const path = parent ? parent + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await walk(path);
      else found.push(path);
    }
  }
  await walk("");
  return found.sort();
}

let home: string;
let storage: string;
let owner: Actor;
const member: Actor = { share: "share-1", member: "member-1", role: "member", epoch: 1 };
/** The host's own record of which folder each tree of the project is. */
const trees = new Map<string, string>();

/** What a host answers for a tree: where it is, and which folder that has to be. */
async function named(path: string | undefined) {
  if (path === undefined) return undefined;
  const { dev, ino } = await stat(path, { bigint: true }).catch(() => ({ dev: 0n, ino: 0n }));
  return { path, dev: String(dev), ino: String(ino) };
}

beforeEach(async () => {
  // The fixtures answer to no one's git settings.
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("XDG_CONFIG_HOME", await folder("config"));
  home = await folder("home");
  storage = join(await folder("storage"), "snapshots");
  trees.clear();
  configureTeamFiles({
    storage,
    treeRoot: async (project, tree) => (project === "project-1" ? named(trees.get(tree)) : undefined),
  });
  openTeam(home);
  owner = await createShare("share-1", { project: "project-1", device: "device-1", name: "Owner" });
  await transact("share-1", (state) => {
    state.members.push({
      id: "member-1", name: "Member", role: "member", device: "device-2", epoch: 1, state: "active", cleanup: false,
    });
  });
});

afterEach(async () => {
  hooks.open = undefined;
  hooks.surveyed = undefined;
  hooks.exact = false;
  hooks.twin = undefined;
  await closeTeam();
  vi.unstubAllEnvs();
  while (temporary.length) {
    const path = temporary.pop()!;
    // Some tests leave folders that cannot be written.
    execFileSync("chmod", ["-R", "u+rwX", path]);
    await rm(path, { recursive: true, force: true });
  }
});

async function tree(files: Record<string, string | Buffer> = {}, id = "main") {
  const root = await folder("tree");
  await write(root, files);
  trees.set(id, root);
  return root;
}

async function repository(files: Record<string, string | Buffer>, tracked: string[] = [], id = "main") {
  const root = await tree(files, id);
  git(root, "init", "-q");
  if (tracked.length) git(root, "add", "-f", "--", ...tracked);
  return root;
}

async function grant(path: string, op: "grant" | "withdraw" = "grant", target = "main") {
  const { policy } = await previewFiles(owner, target);
  return grantFile(owner, { op, tree: target, path, policy });
}

const reasons = async (id = "main") =>
  Object.fromEntries((await previewFiles(owner, id)).files.map((file) => [file.path, file.excluded]));

describe("file scope", () => {
  it("keeps hard exclusions above owner grants", () => {
    expect(fileScope("nested/.env.local", true, true)).toBe("exclude");
    expect(fileScope("local.db", true, false)).toBe("exclude");
    expect(fileScope("local.db", true, true)).toBe("include");
  });

  it("excludes every protected name, in any folder and spelling", () => {
    for (const path of [
      ".env", "a/.ENV", ".env.example", "key.pem", "deep/ID.KEY", "node_modules/x.js", "a/Node_Modules/b",
      ".DS_Store", "dist/out.js", "web/dist/a", ".git", ".git/config", "vendor/.Git/HEAD",
    ]) {
      expect(fileScope(path, false, true), path).toBe("exclude");
    }
    for (const path of ["environment.ts", ".envrc", "keys.ts", "distance.ts", "a/.gitignore", "pem", "my.env"]) {
      expect(fileScope(path, false, false), path).toBe("include");
    }
  });
});

describe("a folder without git", () => {
  it("lists what is shared and tells the owner why the rest is not", async () => {
    await tree({
      "a.txt": "a", "src/b.ts": "b", ".env": "secret", "src/server.pem": "secret",
      "node_modules/x/index.js": "x", "dist/out.js": "x", "notes/private.md": "mine", "notes/keep.md": "ok",
      "src/local/data.txt": "mine", ".gomsoonignore": "notes/*\n!notes/keep.md\n",
      "src/.gomsoonignore": "local/\n",
    });
    expect(await listAllowed(member, "main"))
      .toEqual([".gomsoonignore", "a.txt", "notes/keep.md", "src/.gomsoonignore", "src/b.ts"]);
    expect(await reasons()).toEqual({
      ".env": "protected", ".gomsoonignore": null, "a.txt": null, "dist": "protected", "node_modules": "protected",
      "notes/keep.md": null, "notes/private.md": "owner", "src/.gomsoonignore": null, "src/b.ts": null,
      "src/local": "owner", "src/server.pem": "protected",
    });
  });

  it("does not let a rules file loosen a protected name", async () => {
    await tree({ ".env": "secret", ".gomsoonignore": "!.env\n!dist/\n", "dist/a": "x" });
    expect(await listAllowed(owner, "main")).toEqual([".gomsoonignore"]);
  });

  it("applies the owner's rules to names a shell or git would read specially", async () => {
    await tree({ ":colon": "a", "-dash": "b", "*": "c", "hidden.txt": "d", ".gomsoonignore": "hidden.txt\n" });
    expect(await listAllowed(owner, "main")).toEqual(["*", "-dash", ".gomsoonignore", ":colon"]);
  });

  it("applies a rule to a name stored in the other unicode form", async () => {
    await tree({ ["cafe\u0301.txt"]: "x", ".gomsoonignore": "caf\u00e9.txt\n" });
    expect(await listAllowed(owner, "main")).toEqual([".gomsoonignore"]);
  });

  it("refuses a rules file it cannot read as written", async () => {
    const root = await tree({ "a.txt": "a", "rules": "a.txt\n" });
    await symlink(join(root, "rules"), join(root, ".gomsoonignore"));
    await expect(listAllowed(owner, "main")).rejects.toMatchObject({ code: "failed" });
  });

  it("leaves out names that cannot be written down, and counts them", async () => {
    await tree({ "a.txt": "a", "back\\slash": "x", "bell\u0007": "x" });
    const preview = await previewFiles(owner, "main");
    expect(preview.files.map((file) => file.path)).toEqual(["a.txt"]);
    expect(preview.omitted).toBe(2);
  });

  it("leaves out a bare repository kept inside the tree", async () => {
    const root = await tree({ "a.txt": "a" });
    git(root, "init", "-q", "--bare", "backup.git");
    expect(await listAllowed(owner, "main")).toEqual(["a.txt"]);
    expect((await reasons())["backup.git"]).toBe("protected");
  });

  it("shares nothing of a bare repository that is itself the tree", async () => {
    const root = await tree();
    git(root, "init", "-q", "--bare");
    for (const attempt of [listAllowed, previewFiles, snapshot]) {
      await expect(attempt(owner, "main"), attempt.name).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(await readdir(storage)).toEqual([]);
  });

  it("shares ordinary files that only happen to be named like git's own", async () => {
    await tree({
      "HEAD": "title of a page\n", "objects": "a list\n", "refs": "more\n",
      "docs/HEAD": "heading\n", "docs/objects/a.txt": "a", "docs/refs/b.txt": "b",
    });
    expect(await listAllowed(owner, "main")).toEqual(
      ["HEAD", "docs/HEAD", "docs/objects/a.txt", "docs/refs/b.txt", "objects", "refs"],
    );
  });

  it("goes past a folder it cannot read", async () => {
    const root = await tree({ "a.txt": "a", "locked/b.txt": "b", "listed/c.txt": "c" });
    await chmod(join(root, "locked"), 0o000);
    await chmod(join(root, "listed"), 0o400);
    expect(await listAllowed(owner, "main")).toEqual(["a.txt"]);
    expect(await reasons()).toEqual({ "a.txt": null, "listed": "protected", "locked": "protected" });
  });

  it("fails with a code alone, and no path of the host's", async () => {
    const gone = join(await folder("gone"), "tree");
    trees.set("main", gone);
    for (const attempt of [listAllowed, snapshot, previewFiles]) {
      await expect(attempt(owner, "main"), attempt.name).rejects.toMatchObject({ code: "failed", message: "failed" });
    }
  });

  it("shortens a preview that is too long to send", async () => {
    const root = await tree();
    await Promise.all(Array.from({ length: 10_005 }, (_, at) => writeFile(join(root, "f" + at), "")));
    const preview = await previewFiles(owner, "main");
    expect(preview.files).toHaveLength(10_000);
    expect(preview.omitted).toBe(5);
    expect(await listAllowed(owner, "main")).toHaveLength(10_005);
  });
});

describe("a git repository", () => {
  it("leaves out what git ignores unless it is tracked, and never a tracked protected file", async () => {
    const root = await repository({
      ".gitignore": "*.db\nbuild/\nkeep/\n", "a.txt": "a", "local.db": "mine", "seed.db": "tracked",
      "build/out": "x", "keep/tracked": "t", "keep/other": "mine", ".env": "secret", "sub/info.txt": "x",
      "sub/open.txt": "o",
    }, ["seed.db", "keep/tracked", ".env"]);
    await write(root, { ".git/info/exclude": "sub/info.txt\n" });
    expect(await listAllowed(owner, "main"))
      .toEqual([".gitignore", "a.txt", "keep/tracked", "seed.db", "sub/open.txt"]);
    expect(await reasons()).toEqual({
      ".env": "protected", ".git": "protected", ".gitignore": null, "a.txt": null, "build": "ignored",
      "keep/other": "ignored", "keep/tracked": null, "local.db": "ignored", "seed.db": null,
      "sub/info.txt": "ignored", "sub/open.txt": null,
    });
  });

  it("lets the owner's rules exclude a tracked file", async () => {
    await repository({ "a.txt": "a", "docs/plan.md": "x", ".gomsoonignore": "docs/\n" }, ["docs/plan.md", "a.txt"]);
    expect(await listAllowed(owner, "main")).toEqual([".gomsoonignore", "a.txt"]);
    expect((await reasons())["docs"]).toBe("owner");
  });

  it("follows the rules of a repository inside the tree", async () => {
    const root = await repository({ "a.txt": "a" });
    await write(root, { "vendor/lib/.gitignore": "*.db\n", "vendor/lib/code.ts": "x", "vendor/lib/local.db": "mine" });
    git(join(root, "vendor/lib"), "init", "-q");
    expect(await listAllowed(owner, "main")).toEqual(["a.txt", "vendor/lib/.gitignore", "vendor/lib/code.ts"]);
  });

  it("leaves out a nested folder that claims to be a repository and is not", async () => {
    await repository({ "a.txt": "a", "odd/.git": "gitdir: /Users/dev/nowhere\n", "odd/code.ts": "x" });
    expect(await listAllowed(owner, "main")).toEqual(["a.txt"]);
    expect((await reasons())["odd"]).toBe("protected");
  });

  it.runIf(process.platform === "darwin")("applies git's rules to a name stored in the other unicode form", async () => {
    await repository({ ".gitignore": "caf\u00e9.txt\n", ["cafe\u0301.txt"]: "x" });
    expect(await listAllowed(owner, "main")).toEqual([".gitignore"]);
  });

  it("follows the rules above a project that is a folder of a repository", async () => {
    const above = await folder("above");
    await write(above, { ".gitignore": "*.db\n", "app/a.txt": "a", "app/local.db": "mine" });
    git(above, "init", "-q");
    trees.set("main", join(above, "app"));
    expect(await listAllowed(owner, "main")).toEqual(["a.txt"]);
  });

  it("shares nothing of a project that the repository above ignores as a whole", async () => {
    const above = await folder("above");
    await write(above, { ".gitignore": "app/\n", "app/a.txt": "a", "app/sub/b.txt": "b" });
    git(above, "init", "-q");
    trees.set("main", join(above, "app"));
    expect(await listAllowed(owner, "main")).toEqual([]);
  });

  it("shares nothing it cannot ask git about", async () => {
    const root = await repository({ ".gitignore": "local.db\n", "local.db": "mine" });
    await writeFile(join(root, ".git/config"), "[core\n");
    await expect(listAllowed(owner, "main")).rejects.toMatchObject({ code: "failed" });
  });

  it("shares nothing when git answers for some other folder", async () => {
    const root = await repository({ ".gitignore": "local.db\n", "local.db": "mine" });
    git(root, "config", "core.worktree", await folder("elsewhere"));
    await expect(listAllowed(owner, "main")).rejects.toMatchObject({ code: "failed" });
  });

  it("leaves out a submodule folder that git no longer answers for", async () => {
    const root = await repository({ ".gitignore": "*.db\n", "a.txt": "a", "sub/local.db": "mine" });
    git(root, "update-index", "--add", "--cacheinfo", "160000," + "1".repeat(40) + ",sub");
    expect(await listAllowed(owner, "main")).toEqual([".gitignore", "a.txt"]);
    expect((await reasons())["sub"]).toBe("protected");
  });

  it("leaves out git's own records kept under another name", async () => {
    const root = await tree({ "a.txt": "a" });
    git(root, "init", "-q", "--separate-git-dir", join(root, "store"));
    expect(await listAllowed(owner, "main")).toEqual(["a.txt"]);
    expect((await reasons())["store"]).toBe("protected");
  });

  it("keeps each worktree to its own files and grants", async () => {
    const root = await repository({ ".gitignore": "*.db\n", "a.txt": "a" }, [".gitignore", "a.txt"]);
    git(root, "commit", "-qm", "init");
    const other = join(await folder("worktrees"), "other");
    git(root, "worktree", "add", "-q", "-b", "other", other);
    trees.set("other", other);
    await write(root, { "local.db": "main's" });
    await write(other, { "local.db": "other's", "b.txt": "b" });
    await grant("local.db");
    expect(await listAllowed(owner, "main")).toEqual([".gitignore", "a.txt", "local.db"]);
    expect(await listAllowed(owner, "other")).toEqual([".gitignore", "a.txt", "b.txt"]);
    expect((await reasons("other"))[".git"]).toBe("protected");
  });
});

describe("what the owner lets through one by one", () => {
  it("shares a granted file, also inside an ignored folder, until it is withdrawn", async () => {
    await repository({ ".gitignore": "*.db\nsecrets/\n", "local.db": "mine", "secrets/a": "a", "secrets/b": "b" });
    expect(await grant("local.db")).toBe(1);
    expect(await grant("secrets/a")).toBe(2);
    expect(await listAllowed(member, "main")).toEqual([".gitignore", "local.db", "secrets/a"]);
    expect((await reasons())["secrets/b"]).toBe("ignored");
    expect(await grant("local.db", "withdraw")).toBe(3);
    expect(await listAllowed(member, "main")).toEqual([".gitignore", "secrets/a"]);
  });

  it("survives a restart of the daemon", async () => {
    await repository({ ".gitignore": "*.db\n", "local.db": "mine" });
    await grant("local.db");
    await closeTeam();
    openTeam(home);
    expect(await listAllowed(owner, "main")).toEqual([".gitignore", "local.db"]);
  });

  it("never goes above a protected name or the owner's own rules", async () => {
    await repository({ ".gitignore": "*.db\n.env\n", "local.db": "x", ".env": "s", ".gomsoonignore": "local.db\n" });
    await expect(grant(".env")).rejects.toMatchObject({ code: "not_allowed" });
    await grant("local.db");
    expect(await listAllowed(owner, "main")).toEqual([".gitignore", ".gomsoonignore"]);
    expect((await reasons())["local.db"]).toBe("owner");
  });

  it("is the owner's alone, against the list they were shown", async () => {
    await tree({ "a.txt": "a" });
    const change = { op: "grant" as const, tree: "main", path: "a.txt", policy: 0 };
    await expect(grantFile(member, change)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(previewFiles(member, "main")).rejects.toMatchObject({ code: "not_allowed" });
    await expect(grantFile(owner, { ...change, policy: 1 })).rejects.toMatchObject({ code: "stale" });
    await expect(grantFile(owner, { ...change, tree: "gone" })).rejects.toMatchObject({ code: "not_found" });
    for (const path of ["../outside", "/Users/dev/x", "a//b", ""]) {
      await expect(grantFile(owner, { ...change, path }), path).rejects.toMatchObject({ code: "invalid" });
    }
    expect(await grantFile(owner, change)).toBe(1);
    await expect(grantFile(owner, change)).rejects.toMatchObject({ code: "stale" });
  });

  it("stops at once when a withdrawal cannot be saved", async () => {
    await repository({ ".gitignore": "*.db\n", "local.db": "mine" });
    await grant("local.db");
    await chmod(join(home, "team"), 0o500);
    try {
      await expect(grantFile(owner, { op: "withdraw", tree: "main", path: "local.db", policy: 1 }))
        .rejects.toMatchObject({ code: "failed" });
      expect(committed("share-1")?.fileGrants).toEqual({ policy: 2, grants: [] });
    } finally {
      await chmod(join(home, "team"), 0o700);
    }
    expect(await listAllowed(owner, "main")).toEqual([".gitignore"]);
  });
});

describe("links", () => {
  async function linked() {
    const outside = await folder("outside");
    await write(outside, { "host.txt": "host data", "dir/more.txt": "host data" });
    const root = await tree({ "src/a.ts": "a", "docs/readme": "r", ".env": "s", "private/x": "p", ".gomsoonignore": "private/\n" });
    await symlink("src/a.ts", join(root, "inner"));
    await symlink(join(root, "src/a.ts"), join(root, "docs/absolute"));
    await symlink("../src", join(root, "docs/folder"));
    await symlink("inner", join(root, "chain"));
    await symlink(join(outside, "host.txt"), join(root, "out"));
    await symlink(join(outside, "dir"), join(root, "outdir"));
    await symlink("../" + basename(outside) + "/host.txt", join(root, "climbs"));
    await symlink(".env", join(root, "to-env"));
    await symlink("private/x", join(root, "to-private"));
    await symlink("missing", join(root, "broken"));
    await symlink("loop", join(root, "loop"));
    await symlink(".", join(root, "self"));
    await link(join(outside, "host.txt"), join(root, "hard"));
    return { root, outside };
  }

  it("keeps only links to shared targets inside the tree", async () => {
    await linked();
    expect(await listAllowed(owner, "main"))
      .toEqual([".gomsoonignore", "chain", "docs/absolute", "docs/folder", "docs/readme", "inner", "src/a.ts"]);
    expect(await reasons()).toMatchObject({
      out: "outside", outdir: "outside", climbs: "outside", "to-env": "protected", "to-private": "owner",
      broken: "outside", loop: "outside", self: "protected", hard: "outside",
    });
  });

  it("copies them as relative links, without the host's paths", async () => {
    const { root } = await linked();
    const taken = await snapshot(member, "main");
    for (const copy of [taken.root, join(dirname(taken.root), "base")]) {
      expect(await readlink(join(copy, "inner"))).toBe("src/a.ts");
      expect(await readlink(join(copy, "docs/absolute"))).toBe("../src/a.ts");
      expect(await readlink(join(copy, "docs/folder"))).toBe("../src");
      expect(await readlink(join(copy, "chain"))).toBe("src/a.ts");
      expect(await readFile(join(copy, "docs/folder/a.ts"), "utf8")).toBe("a");
    }
    // What the owner wrote stays the owner's, and is what a later change is compared with.
    const manifest = await readFile(join(dirname(taken.root), "manifest.json"), "utf8");
    expect(JSON.parse(manifest).entries).toContainEqual(
      { path: "docs/absolute", type: "link", target: "../src/a.ts", original: join(root, "src/a.ts") },
    );
  });
});

describe("a snapshot", () => {
  it("holds exactly the listed files, with their bytes and execute bits", async () => {
    const big = randomBytes(5 * 1024 * 1024);
    const root = await repository({
      ".gitignore": "*.db\n", "run.sh": "#!/bin/sh\n", "big.bin": big, "local.db": "mine", ".env": "s",
      "node_modules/x": "x", "a/b/c.txt": "c",
    });
    await chmod(join(root, "run.sh"), 0o755);
    await chmod(join(root, "a/b/c.txt"), 0o444);
    await mkdir(join(root, "empty"));
    const taken = await snapshot(member, "main");
    const base = join(dirname(taken.root), "base");
    expect(taken.tree).toBe("main");
    expect(taken.root.startsWith(storage + "/")).toBe(true);
    for (const copy of [taken.root, base]) {
      expect(await contents(copy)).toEqual(await listAllowed(member, "main"));
      expect((await readFile(join(copy, "big.bin"))).equals(big)).toBe(true);
      expect((await lstat(join(copy, "run.sh"))).mode & 0o111).toBe(0o111);
    }
    expect((await lstat(join(taken.root, "a/b/c.txt"))).mode & 0o777).toBe(0o444);
    expect((await lstat(join(taken.root, "empty"))).isDirectory()).toBe(true);
    expect((await lstat(join(base, "big.bin"))).mode & 0o222).toBe(0);
    expect((await lstat(storage)).mode & 0o777).toBe(0o700);
    expect((await lstat(dirname(taken.root))).mode & 0o777).toBe(0o700);
    await writeFile(join(root, "big.bin"), "edited by the owner");
    await writeFile(join(taken.root, "a/b/new"), "from the run");
    expect((await readFile(join(base, "big.bin"))).equals(big)).toBe(true);
    await releaseSnapshot(taken);
    expect(await readdir(storage)).toEqual([]);
  });

  it("goes past excluded files of any size, and refuses shared ones over the limit", async () => {
    const root = await repository({ ".gitignore": "*.img\n", "disk.img": "", "a.txt": "a" });
    await truncate(join(root, "disk.img"), 400 * 1024 * 1024);
    await releaseSnapshot(await snapshot(owner, "main"));
    await grant("disk.img");
    await expect(snapshot(owner, "main")).rejects.toMatchObject({ code: "unsupported" });
    expect(await readdir(storage)).toEqual([]);
  });

  it("takes a tree only by the ID the host knows it under", async () => {
    const root = await tree({ "a.txt": "a" });
    for (const id of [root, "../main", "gone", ""]) {
      await expect(snapshot(owner, id), id).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("is refused to someone who no longer has access, even while it is being made", async () => {
    await tree({ "a.txt": "a" });
    let removal: Promise<void> | undefined;
    hooks.open = async (path) => {
      if (path.endsWith("/a.txt")) await (removal ??= removeMember(owner, "member-1"));
    };
    await expect(snapshot(member, "main")).rejects.toMatchObject({ code: "not_allowed" });
    await expect(listAllowed(member, "main")).rejects.toMatchObject({ code: "not_allowed" });
    expect(await readdir(storage)).toEqual([]);
  });

  it("refuses a folder other than the one the host answers for", async () => {
    const root = await tree({ "a.txt": "a" });
    const approved = await named(await folder("approved"));
    configureTeamFiles({ storage, treeRoot: async () => ({ ...approved!, path: root }) });
    await expect(listAllowed(owner, "main")).rejects.toMatchObject({ code: "not_found" });
  });

  it("is never kept inside the project or in a folder others can read", async () => {
    const root = await tree({ "a.txt": "a" });
    const treeRoot = async () => named(root);
    configureTeamFiles({ storage: join(root, "snapshots"), treeRoot });
    await expect(snapshot(owner, "main")).rejects.toMatchObject({ code: "failed" });
    expect(await readdir(root)).toEqual(["a.txt"]);
    const shared = await folder("shared");
    await chmod(shared, 0o755);
    configureTeamFiles({ storage: shared, treeRoot });
    await expect(snapshot(owner, "main")).rejects.toMatchObject({ code: "failed" });
    expect(await readdir(shared)).toEqual([]);
  });

  describe("while files are being replaced", () => {
    async function attempt(change: (root: string, outside: string) => Promise<void>) {
      const outside = await folder("outside");
      await write(outside, { "a.txt": "host data" });
      const root = await tree({ "src/a.txt": "mine" });
      let done = false;
      hooks.open = async (path) => {
        if (done || path !== join(root, "src/a.txt")) return;
        done = true;
        await change(root, outside);
      };
      await expect(snapshot(owner, "main")).rejects.toMatchObject({ code: "stale" });
      expect(done).toBe(true);
      expect(await readdir(storage)).toEqual([]);
    }

    it("refuses a file that became a link out of the tree", () => attempt(async (root, outside) => {
      await unlink(join(root, "src/a.txt"));
      await symlink(join(outside, "a.txt"), join(root, "src/a.txt"));
    }));

    it("refuses a folder that became a link out of the tree", () => attempt(async (root, outside) => {
      await rename(join(root, "src"), join(root, "moved"));
      await symlink(outside, join(root, "src"));
    }));

    it("refuses another file put in the same place", () => attempt(async (root, outside) => {
      await rename(join(outside, "a.txt"), join(root, "src/a.txt"));
    }));

    it("refuses a file rewritten while it is read", () => attempt(async (root) => {
      await writeFile(join(root, "src/a.txt"), "changed under the reader");
    }));
  });
});

describe("a snapshot of a tree whose sharing changes while it is copied", () => {
  /** Makes one change just as the first shared file is opened for copying. */
  async function during(change: (root: string) => unknown) {
    const root = await repository(
      {
        ".gitignore": "*.db\nbuild/\n", "a.txt": "a", "z.txt": "z", "sub/c.txt": "c",
        "seed.db": "tracked", "local.db": "mine",
      },
      ["seed.db"],
    );
    await grant("local.db");
    let done = false;
    hooks.open = async (path) => {
      if (done || path !== join(root, ".gitignore")) return;
      done = true;
      await change(root);
    };
    return { root, taken: snapshot(owner, "main"), happened: () => done };
  }

  it.each<[string, (root: string) => unknown]>([
    ["a new rules file takes a copied file", (root) => writeFile(join(root, ".gomsoonignore"), "z.txt\n")],
    ["a new rules file takes nothing yet", async (root) => {
      await write(root, { ".git/info/exclude": "sub/.gomsoonignore\n" });
      await write(root, { "sub/.gomsoonignore": "*.tmp\n" });
    }],
    ["a new ignore file takes a copied file", (root) => write(root, { "sub/.gitignore": "c.txt\n" })],
    ["git's own exclude list changes", (root) => write(root, { ".git/info/exclude": "z.txt\n" })],
    ["git stops tracking a copied file", (root) => git(root, "rm", "-q", "--cached", "seed.db")],
    ["a shared file appears", (root) => writeFile(join(root, "new.txt"), "n")],
    ["a grant is withdrawn", () => grant("local.db", "withdraw")],
    ["the host knows the tree under another folder", async () => {
      const moved = await folder("moved");
      await write(moved, { "a.txt": "other" });
      trees.set("main", moved);
    }],
  ])("is abandoned, and nothing of it kept, when %s", async (_label, change) => {
    const { taken, happened } = await during(change);
    await expect(taken).rejects.toMatchObject({ code: "stale" });
    expect(happened()).toBe(true);
    expect(await readdir(storage)).toEqual([]);
  });

  it("goes ahead when only something that is not shared appears", async () => {
    const { taken, happened } = await during((root) => write(root, { "build/log": "x", "other.db": "x", ".env": "s" }));
    await releaseSnapshot(await taken);
    expect(happened()).toBe(true);
  });
});

/** What a run would send back: the work copy through the real transfer code. */
async function returned(taken: Snapshot, edit?: (work: string) => Promise<unknown>) {
  await edit?.(taken.root);
  const result = await folder("result");
  const writer = await resultWriter(result, taken.root);
  for await (const frame of await sourceFrames(taken.root)) await writer.add(frame);
  await writer.finish();
  return { result, links: writer.links };
}

describe("what a run sends back", () => {
  async function run(edit?: (work: string) => Promise<unknown>, meanwhile?: (root: string) => Promise<unknown>) {
    const root = await repository({
      ".gitignore": "*.db\ncoverage/\n", ".gomsoonignore": "private/\n", "a.txt": "a", "b.txt": "b", "c.sh": "c",
      "local.db": "mine", "dist/kept.js": "tracked", "private/x": "p",
    }, ["dist/kept.js"]);
    await symlink("a.txt", join(root, "alias"));
    await grant("local.db");
    const taken = await snapshot(member, "main");
    const { result, links } = await returned(taken, edit);
    await meanwhile?.(root);
    return snapshotChanges(member, taken, result, links);
  }

  it("is no change when nothing was done", async () => {
    expect(await run()).toEqual({ files: [], held: null });
  });

  it("names what was added, changed and deleted", async () => {
    expect(await run(async (work) => {
      await writeFile(join(work, "a.txt"), "A");
      await chmod(join(work, "c.sh"), 0o755);
      await unlink(join(work, "b.txt"));
      await write(work, { "new/file.ts": "x" });
    })).toEqual({
      files: [
        { path: "a.txt", change: "modified" }, { path: "b.txt", change: "deleted" },
        { path: "c.sh", change: "modified" }, { path: "new/file.ts", change: "added" },
      ],
      held: null,
    });
  });

  it("leaves temporary build output behind", async () => {
    expect(await run(async (work) => {
      await write(work, { "dist/bundle.js": "x", "web/dist/a.js": "x", "sub/.DS_Store": "x", "a.txt": "A" });
      await symlink("bundle.js", join(work, "dist/latest"));
    })).toEqual({ files: [{ path: "a.txt", change: "modified" }], held: null });
  });

  it.each([
    ["a protected name", ".env"],
    ["a key", "certs/new.pem"],
    ["a file git would ignore", "new.db"],
    ["a file in a folder git would ignore", "coverage/out.txt"],
    ["a file the owner's rules exclude", "private/new"],
    ["a tracked file that was never shared", "dist/kept.js"],
    ["a rule that could widen what is shared", ".gitignore"],
    ["a new rules file", "sub/.gomsoonignore"],
    ["a name that differs from an excluded one only in case", "Private/other"],
  ])("is held as a whole for %s", async (_label, path) => {
    const changes = await run(async (work) => {
      await write(work, { [path]: "from the run" });
      await writeFile(join(work, "a.txt"), "A");
    });
    expect(changes.held).toBe("excluded");
    expect(changes.files).toContainEqual({ path: "a.txt", change: "modified" });
    expect(changes.files.map((file) => file.path)).toContain(path);
  });

  it("is held when what it changed stopped being shared meanwhile", async () => {
    const edit = (work: string) => writeFile(join(work, "local.db"), "from the run");
    expect((await run(edit, async () => grant("local.db", "withdraw"))).held).toBe("excluded");
  });

  it("is held when the owner now excludes what it changed", async () => {
    const edit = (work: string) => writeFile(join(work, "a.txt"), "A");
    expect((await run(edit, (root) => writeFile(join(root, ".gomsoonignore"), "a.txt\n"))).held).toBe("excluded");
  });

  describe("for a file the owner has since removed", () => {
    type Change = "modified" | "deleted";
    type Meanwhile = (root: string) => Promise<unknown>;
    const gone = (root: string) => unlink(join(root, "docs/plan.md"));
    const folderGone = (root: string) => rm(join(root, "docs"), { recursive: true });

    /** The run edits `a.txt` and changes or deletes `docs/plan.md`, which the owner removes meanwhile. */
    async function removed(change: Change, meanwhile: Meanwhile) {
      const root = await repository({ "a.txt": "a", "docs/plan.md": "p" });
      const taken = await snapshot(member, "main");
      const { result, links } = await returned(taken, async (work) => {
        await writeFile(join(work, "a.txt"), "A");
        if (change === "modified") await writeFile(join(work, "docs/plan.md"), "from the run");
        else await unlink(join(work, "docs/plan.md"));
      });
      await meanwhile(root);
      const changes = await snapshotChanges(member, taken, result, links);
      expect(changes.files).toEqual([{ path: "a.txt", change: "modified" }, { path: "docs/plan.md", change }]);
      return changes.held;
    }

    const excluding: [string, Meanwhile][] = [
      ["the owner's rules name it", async (root) => {
        await gone(root);
        await write(root, { ".gomsoonignore": "plan.md\n" });
      }],
      ["the owner's rules name its folder", async (root) => {
        await folderGone(root);
        await write(root, { ".gomsoonignore": "docs/\n" });
      }],
      ["git now ignores it", async (root) => {
        await gone(root);
        await write(root, { ".git/info/exclude": "plan.md\n" });
      }],
      ["git now ignores its folder", async (root) => {
        await folderGone(root);
        await write(root, { ".gitignore": "docs/\n" });
      }],
    ];

    describe.each<Change>(["modified", "deleted"])("that the run %s", (change) => {
      it.each(excluding)("is held as a whole when %s", async (_label, meanwhile) => {
        expect(await removed(change, meanwhile)).toBe("excluded");
      });

      it.each<[string, Meanwhile]>([
        ["nothing rules it out", gone],
        ["nothing rules its folder out", folderGone],
        ["git still tracks it", async (root) => {
          git(root, "add", "docs/plan.md");
          await gone(root);
          await write(root, { ".git/info/exclude": "plan.md\n" });
        }],
      ])("is left to the comparison when %s", async (_label, meanwhile) => {
        expect(await removed(change, meanwhile)).toBeNull();
      });

      it("is held when its folder is now a link", async () => {
        expect(await removed(change, async (root) => {
          await rename(join(root, "docs"), join(root, "papers"));
          await symlink("papers", join(root, "docs"));
        })).toBe("unsupported");
      });
    });
  });

  it("leaves the owner's own later edits to the comparison", async () => {
    const edit = (work: string) => writeFile(join(work, "a.txt"), "A");
    expect(await run(edit, (root) => writeFile(join(root, "a.txt"), "owner")))
      .toEqual({ files: [{ path: "a.txt", change: "modified" }], held: null });
  });

  it.each<[string, (work: string) => Promise<unknown>]>([
    ["a new link", (work) => symlink("a.txt", join(work, "another"))],
    ["a link pointed elsewhere", async (work) => {
      await unlink(join(work, "alias"));
      await symlink("b.txt", join(work, "alias"));
    }],
    ["a link replaced by a file", async (work) => {
      await unlink(join(work, "alias"));
      await writeFile(join(work, "alias"), "a");
    }],
    ["a file replaced by a link", async (work) => {
      await unlink(join(work, "b.txt"));
      await symlink("a.txt", join(work, "b.txt"));
    }],
  ])("is held for %s, which it cannot publish", async (_label, edit) => {
    expect((await run(edit)).held).toBe("unsupported");
  });

  it("is held for entries it will not take, and never counts them as deleted", async () => {
    await repository({ "a.txt": "a", "b.txt": "b" }, ["a.txt", "b.txt"]);
    const taken = await snapshot(member, "main");
    const { result, links } = await returned(taken, async (work) => {
      await writeFile(join(work, "a.txt"), "A");
      await unlink(join(work, "b.txt"));
    });
    const refused = (path: string) => ({ path, unsupported: true as const });
    expect(await snapshotChanges(member, taken, result, [...links, refused("b.txt"), refused("odd")])).toEqual({
      files: [
        { path: "a.txt", change: "modified" }, { path: "b.txt", change: "modified" }, { path: "odd", change: "added" },
      ],
      held: "unsupported",
    });
    // Held even where build output would be left behind, under the protected name's reason.
    const below = await snapshotChanges(member, taken, result, [...links, refused("dist/tool")]);
    expect(below.files).toContainEqual({ path: "dist/tool", change: "added" });
    expect(below.held).toBe("excluded");
  });

  it("can delete a link without touching its target", async () => {
    expect(await run((work) => unlink(join(work, "alias"))))
      .toEqual({ files: [{ path: "alias", change: "deleted" }], held: null });
  });

  it("is checked only for the share and tree the copy was made from", async () => {
    await tree({ "a.txt": "a" });
    const taken = await snapshot(owner, "main");
    const { result, links } = await returned(taken);
    const other = await createShare("share-2", { project: "project-1", device: "device-1", name: "Owner" });
    await expect(snapshotChanges(other, taken, result, links)).rejects.toMatchObject({ code: "not_allowed" });
    await expect(snapshotChanges(owner, { ...taken, root: result }, result, links))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(releaseSnapshot({ ...taken, root: result })).rejects.toMatchObject({ code: "not_found" });
    trees.set("main", await folder("moved"));
    await expect(snapshotChanges(owner, taken, result, links)).rejects.toMatchObject({ code: "stale" });
  });
});

// Opt in on a Mac with virtualization, after a desktop build.
describe.runIf(process.env.GOMSOON_TEST_GUEST === "1")("a snapshot in a real Linux guest", () => {
  it("works there with its links and execute bits, and comes back as it went", async () => {
    const { configureGuestRuntime, openGuest } = await import("./guest.js");
    const script = fileURLToPath(new URL("../../../desktop/scripts/boot-archive.mjs", import.meta.url));
    const resources = execFileSync(
      process.execPath, [script, await folder("resources"), process.env.GOMSOON_TEST_GUEST_RESOURCES ?? ""],
      { encoding: "utf8" },
    ).trim();
    configureGuestRuntime({ resources, cache: await folder("cache"), packaged: false });
    const root = await repository({ ".gitignore": "*.db\n", "src/run.sh": "#!/bin/sh\necho ran\n", "local.db": "x" });
    await chmod(join(root, "src/run.sh"), 0o755);
    await mkdir(join(root, "docs"));
    await symlink(join(root, "src/run.sh"), join(root, "docs/run"));
    await symlink("src", join(root, "code"));
    const taken = await snapshot(member, "main");
    const guest = await openGuest("files-run", "default");
    try {
      await guest.stage(taken.root);
      const printed: Buffer[] = [];
      expect(await guest.exec(
        ["sh", "-c", 'readlink docs/run; readlink code; docs/run; test ! -e local.db && echo absent'],
        { output: (chunk) => printed.push(chunk) },
      )).toBe(0);
      expect(Buffer.concat(printed).toString()).toBe("../src/run.sh\nsrc\nran\nabsent\n");
      const unchanged = await folder("result");
      expect(await snapshotChanges(member, taken, unchanged, await guest.collect(unchanged)))
        .toEqual({ files: [], held: null });
      expect(await guest.exec(["sh", "-c", "echo more >> code/run.sh && ln -sfn run.sh docs/run"])).toBe(0);
      const changed = await folder("result");
      expect(await snapshotChanges(member, taken, changed, await guest.collect(changed))).toEqual({
        files: [{ path: "docs/run", change: "modified" }, { path: "src/run.sh", change: "modified" }],
        held: "unsupported",
      });
      // Links the host will not take do not cost the run the rest of its work.
      expect(await guest.exec(["sh", "-c", [
        "echo made > notes.txt",
        "ln -sfn /etc/passwd docs/run",
        "ln -sfn /etc/hostname src/run.sh",
        "ln -s ../../../etc/hosts climbing",
        "mkdir -p venv/bin && ln -s /usr/bin/env venv/bin/python",
      ].join(" && ")])).toBe(0);
      const rest = await folder("result");
      const links = await guest.collect(rest);
      expect([...links].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
        { path: "climbing", unsupported: true },
        { path: "code", target: "src" },
        { path: "docs/run", unsupported: true },
        { path: "src/run.sh", unsupported: true },
        { path: "venv/bin/python", unsupported: true },
      ]);
      expect(JSON.stringify(links)).not.toMatch(/etc|passwd|usr/);
      // Plain files and folders only: none of the links was made on the host.
      expect(await contents(rest)).toEqual([".gitignore", "notes.txt"]);
      expect(await readFile(join(rest, "notes.txt"), "utf8")).toBe("made\n");
      expect(await snapshotChanges(member, taken, rest, links)).toEqual({
        files: [
          { path: "climbing", change: "added" }, { path: "docs/run", change: "modified" },
          { path: "notes.txt", change: "added" }, { path: "src/run.sh", change: "modified" },
          { path: "venv/bin/python", change: "added" },
        ],
        held: "unsupported",
      });
      expect(await readFile(join(root, "src/run.sh"), "utf8")).toBe("#!/bin/sh\necho ran\n");
      expect(await readlink(join(root, "docs/run"))).toBe(join(root, "src/run.sh"));
      expect(await contents(root)).not.toContain("notes.txt");
    } finally {
      await guest.close();
    }
    await releaseSnapshot(taken);
  }, 300_000);
});

describe("a download under way, and the host user's own git exclusions", () => {
  /** A file of three parts, with the first part already handed over. */
  async function started() {
    const root = await tree({ "data.bin": randomBytes(600 * 1024) });
    git(root, "init", "-q");
    const file = await openDownload(member, "main", "data.bin");
    const parts = file.chunks()[Symbol.asyncIterator]();
    expect((await parts.next()).done).toBe(false);
    return parts;
  }

  it("stops when the default global ignore file starts to cover the file", async () => {
    const parts = await started();
    await write(process.env["XDG_CONFIG_HOME"]!, { "git/ignore": "data.bin\n" });
    await expect(parts.next()).rejects.toMatchObject({ code: "stale" });
  });

  it("stops when the global settings come to name an ignore file that covers it", async () => {
    const parts = await started();
    const settings = await folder("settings");
    await write(settings, { ignore: "*.bin\n" });
    await write(settings, { config: `[core]\n\texcludesFile = ${join(settings, "ignore")}\n` });
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(settings, "config"));
    await expect(parts.next()).rejects.toMatchObject({ code: "stale" });
  });

  it("goes on when the exclusions do not cover it", async () => {
    const parts = await started();
    await write(process.env["XDG_CONFIG_HOME"]!, { "git/ignore": "*.log\n" });
    expect((await parts.next()).done).toBe(false);
    expect((await parts.next()).done).toBe(false);
    expect((await parts.next()).done).toBe(true);
  });
});

describe("a download whose rules change while the tree is being looked at", () => {
  const data = () => ({ "kept/data.bin": randomBytes(1024) });

  it.each([
    ["is rewritten", { ".gomsoonignore": "nothing\n" }, ".gomsoonignore"],
    ["appears at the top", {}, ".gomsoonignore"],
    ["appears beside the file", {}, "kept/.gomsoonignore"],
  ])("does not start when a rules file %s", async (_, rules, changed) => {
    const root = await tree({ ...data(), ...rules });
    hooks.surveyed = () => write(root, { [changed]: "data.bin\n" });
    await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject({ code: "stale" });
  });

  it("does not start when a rules file that held the file back is removed", async () => {
    const root = await tree({ ...data(), ".gomsoonignore": "nothing\n" });
    hooks.surveyed = () => unlink(join(root, ".gomsoonignore"));
    await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject({ code: "stale" });
  });

  it("goes on when the rules stay as they were read", async () => {
    await tree({ ...data(), ".gomsoonignore": "other\n", "kept/.gomsoonignore": "else\n" });
    const file = await openDownload(member, "main", "kept/data.bin");
    let size = 0;
    for await (const bytes of file.chunks()) size += bytes.byteLength;
    expect(size).toBe(1024);
  });
});

describe("a rules file spelled in other letters, on a volume that tells case apart", () => {
  beforeEach(() => { hooks.exact = true; });
  const size = 600 * 1024;
  const data = () => ({ "kept/data.bin": randomBytes(size) });
  /** A download with its first part already handed over. */
  async function started() {
    const file = await openDownload(member, "main", "kept/data.bin");
    const parts = file.chunks()[Symbol.asyncIterator]();
    expect((await parts.next()).done).toBe(false);
    return parts;
  }

  it("is a rules file to the survey", async () => {
    const root = await tree({ ...data(), ".GOMSOONIGNORE": "data.bin\n" });
    await expect(lstat(join(root, ".gomsoonignore"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject({ code: "not_found" });
  });

  it.each([".GOMSOONIGNORE", "kept/.GomsoonIgnore"])(
    "stops a download when %s appears while the tree is being looked at", async (rules) => {
      const root = await tree(data());
      hooks.surveyed = () => write(root, { [rules]: "data.bin\n" });
      await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject({ code: "stale" });
    });

  it.each([".GOMSOONIGNORE", "kept/.GomsoonIgnore"])("stops before the next part when %s appears", async (rules) => {
    const root = await tree(data());
    const parts = await started();
    await write(root, { [rules]: "data.bin\n" });
    await expect(parts.next()).rejects.toMatchObject({ code: "stale" });
  });

  it.each([
    ["rewritten", (path: string) => writeFile(path, "data.bin\n")],
    ["removed", (path: string) => unlink(path)],
    ["renamed", (path: string) => rename(path, join(dirname(path), ".gomsoonignore"))],
  ])("stops before the next part when one that was there is %s", async (_, change) => {
    const root = await tree({ ...data(), ".GOMSOONIGNORE": "other\n" });
    const parts = await started();
    await change(join(root, ".GOMSOONIGNORE"));
    await expect(parts.next()).rejects.toMatchObject({ code: "stale" });
  });

  it("goes on while one that was there stays as it was", async () => {
    await tree({ ...data(), ".GOMSOONIGNORE": "other\n" });
    const parts = await started();
    expect((await parts.next()).done).toBe(false);
    expect((await parts.next()).done).toBe(false);
    expect((await parts.next()).done).toBe(true);
  });
});

describe.each([["after", false], ["before", true]])(
  "two spellings of a rules file in one folder, the second listed %s the first", (_, first) => {
    const size = 600 * 1024;
    /** A tree with one rules file in `folder`, not yet doubled. */
    const ruled = (folder: string) => tree({
      "kept/data.bin": randomBytes(size), [join(folder, ".gomsoonignore")]: "other\n",
    });
    const unsupported = { code: "unsupported" };

    it.each(["", "kept"])("share nothing by either, with the two in '%s'", async (folder) => {
      const root = await ruled(folder);
      hooks.twin = { folder: join(root, folder).replace(/\/$/, ""), first };
      await expect(listAllowed(member, "main")).rejects.toMatchObject(unsupported);
      await expect(previewFiles(owner, "main")).rejects.toMatchObject(unsupported);
      await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject(unsupported);
    });

    it.each(["", "kept"])("start no download when the second appears in '%s' while the tree is looked at",
      async (folder) => {
        const root = await ruled(folder);
        hooks.surveyed = async () => { hooks.twin = { folder: join(root, folder).replace(/\/$/, ""), first }; };
        await expect(openDownload(member, "main", "kept/data.bin")).rejects.toMatchObject(unsupported);
      });

    it.each(["", "kept"])("stop before the next part when the second appears in '%s'", async (folder) => {
      const root = await ruled(folder);
      const file = await openDownload(member, "main", "kept/data.bin");
      const parts = file.chunks()[Symbol.asyncIterator]();
      expect((await parts.next()).done).toBe(false);
      hooks.twin = { folder: join(root, folder).replace(/\/$/, ""), first };
      await expect(parts.next()).rejects.toMatchObject(unsupported);
    });
  });
