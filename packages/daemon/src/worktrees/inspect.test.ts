import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, type CreatedWorktree } from "./create.js";
import { WorktreeError, WorktreeUnreadableError } from "./errors.js";
import { holdsWork, inspectWorktree } from "./inspect.js";
import { defaultBase, refExists } from "./repository.js";
import {
  commit,
  git,
  makeSandbox,
  shimGit,
  useTestGitConfig,
  write,
  type Sandbox,
} from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;
let made: CreatedWorktree;
beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());
beforeEach(async () => {
  sandbox = makeSandbox();
  made = await createWorktree({
    cwd: sandbox.repo,
    root: sandbox.root,
    branch: { kind: "new", name: "topic" },
    ownerId: "owner",
  });
});
afterEach(() => sandbox.remove());

const inspect = () =>
  inspectWorktree(made.path, { baseCommit: made.baseCommit, baseRef: made.base });

const nothing = {
  changed: [],
  untracked: [],
  ignoredFolders: [],
  unpushed: { count: 0, subjects: [] },
  operation: null,
  submodules: [],
  nested: [],
  locked: false,
};

/** Puts the worktree's work on the remote's main as a single commit and drops the branch there. */
function squashMergeIntoRemote(): void {
  git(made.path, "push", "-q", "origin", "topic");
  git(sandbox.repo, "merge", "-q", "--squash", "topic");
  git(sandbox.repo, "commit", "-qm", "squashed");
  git(sandbox.repo, "push", "-q", "origin", "main");
  git(sandbox.repo, "push", "-q", "origin", "--delete", "topic");
  git(sandbox.repo, "fetch", "-q", "--prune");
}

describe("inspectWorktree", () => {
  it.each(["rev-parse --verify --quiet HEAD", "show-ref", "config --includes"])(
    "does not take a killed git for an answer (%s)",
    async (command) => {
      commit(made.path, "cart.ts", "mine\n");
      // `show-ref` is only asked through a base that names a branch.
      const undo = shimGit(sandbox.dir, command, "kill -9 $$");
      try {
        await expect(
          command === "show-ref" ? refExists(made.path, "refs/heads/topic") : inspect(),
        ).rejects.toThrow(WorktreeError);
      } finally {
        undo();
      }
    },
  );

  it("does not pick another base when git is killed while naming the default", async () => {
    const undo = shimGit(sandbox.dir, "symbolic-ref --quiet refs/remotes/origin/HEAD", "kill -9 $$");
    try {
      await expect(defaultBase(sandbox.repo)).rejects.toThrow(WorktreeError);
    } finally {
      undo();
    }
  });

  it("finds nothing in a fresh worktree", async () => {
    expect(await inspect()).toMatchObject({ ...nothing, branch: "topic" });
  });

  it("finds staged, unstaged and deleted files", async () => {
    write(made.path, "cart.ts", "edited\n");
    write(made.path, "staged.ts", "new\n");
    git(made.path, "add", "staged.ts");
    rmSync(join(made.path, ".gitignore"));
    expect((await inspect()).changed).toEqual([".gitignore", "cart.ts", "staged.ts"]);
  });

  it("finds untracked files even when the repository hides them from status", async () => {
    git(sandbox.repo, "config", "status.showUntrackedFiles", "no");
    write(made.path, "notes/idea.md", "idea\n");
    expect((await inspect()).untracked).toEqual(["notes/idea.md"]);
  });

  it("does not count ignored content as work", async () => {
    write(made.path, ".env", "KEY=1\n");
    write(made.path, "node_modules/a/index.js", "1\n");
    const found = await inspect();
    expect(found).toMatchObject({ ignoredFolders: ["node_modules/"], changed: [], untracked: [] });
    expect(holdsWork(found)).toBe(false);
  });

  it("does not count a repository under an ignored folder", async () => {
    mkdirSync(join(made.path, "node_modules/tool"), { recursive: true });
    git(join(made.path, "node_modules/tool"), "init", "-q");
    expect(holdsWork(await inspect())).toBe(false);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "finds an edit git was told to overlook with %s",
    async (flag) => {
      git(made.path, "update-index", flag, "cart.ts");
      write(made.path, "cart.ts", "local only\n");
      expect((await inspect()).changed).toEqual(["cart.ts"]);
    },
  );

  it("counts commits that are not on any remote until they are pushed", async () => {
    commit(made.path, "cart.ts", "one\n", "first");
    commit(made.path, "cart.ts", "two\n", "second");
    expect((await inspect()).unpushed).toEqual({ count: 2, subjects: ["second", "first"] });
    git(made.path, "push", "-q", "origin", "topic");
    expect((await inspect()).unpushed.count).toBe(0);
  });

  it("does not count work that was squash merged and whose remote branch is gone", async () => {
    commit(made.path, "cart.ts", "one\n");
    commit(made.path, "other.ts", "two\n");
    squashMergeIntoRemote();
    expect((await inspect()).unpushed.count).toBe(0);
  });

  it("does not count squash-merged work after later commits on main edit the same lines", async () => {
    commit(made.path, "cart.ts", "one\n");
    commit(made.path, "other.ts", "two\n");
    squashMergeIntoRemote();
    commit(sandbox.repo, "cart.ts", "later edit on main\n", "follow-up");
    git(sandbox.repo, "push", "-q", "origin", "main");
    git(sandbox.repo, "fetch", "-q", "--prune");
    expect((await inspect()).unpushed.count).toBe(0);
  });

  it("does not count a squash-merged rename after later commits on main edit the renamed file", async () => {
    git(made.path, "mv", "cart.ts", "basket.ts");
    git(made.path, "commit", "-qm", "rename cart");
    squashMergeIntoRemote();
    commit(sandbox.repo, "basket.ts", "later edit on renamed file\n", "follow-up");
    git(sandbox.repo, "push", "-q", "origin", "main");
    git(sandbox.repo, "fetch", "-q", "--prune");
    expect((await inspect()).unpushed.count).toBe(0);
  });

  it("still counts a new commit after a squash merge when main also moved on", async () => {
    commit(made.path, "cart.ts", "one\n");
    squashMergeIntoRemote();
    commit(sandbox.repo, "cart.ts", "later edit on main\n", "follow-up");
    git(sandbox.repo, "push", "-q", "origin", "main");
    git(sandbox.repo, "fetch", "-q", "--prune");
    commit(made.path, "cart.ts", "one more\n");
    expect((await inspect()).unpushed.count).toBe(2);
  });

  it("still counts a whitespace-only commit made after a squash merge", async () => {
    commit(made.path, "cart.ts", "const x = 1;\n");
    squashMergeIntoRemote();
    commit(sandbox.repo, "cart.ts", "const x = 2;\n", "follow-up");
    git(sandbox.repo, "push", "-q", "origin", "main");
    git(sandbox.repo, "fetch", "-q", "--prune");
    commit(made.path, "cart.ts", "  const x = 1;\n", "indent");
    expect((await inspect()).unpushed.count).toBe(2);
  });

  it("does not confuse an unrelated edit to the same file with a squash merge", async () => {
    commit(made.path, "cart.ts", "mine\n");
    commit(sandbox.repo, "cart.ts", "theirs\n");
    git(sandbox.repo, "push", "-q", "origin", "main");
    git(sandbox.repo, "fetch", "-q", "--prune");
    expect((await inspect()).unpushed.count).toBe(1);
  });

  it("counts again once there is work after the squash merge", async () => {
    commit(made.path, "cart.ts", "one\n");
    squashMergeIntoRemote();
    commit(made.path, "cart.ts", "one more\n");
    expect((await inspect()).unpushed.count).toBe(2);
  });

  it("counts commits that cancel each other out", async () => {
    commit(made.path, "cart.ts", "one\n");
    git(made.path, "revert", "--no-edit", "HEAD");
    expect((await inspect()).unpushed.count).toBe(2);
  });

  it("counts work merged only into a local branch", async () => {
    commit(made.path, "cart.ts", "one\n");
    git(sandbox.repo, "merge", "-q", "topic");
    expect((await inspect()).unpushed.count).toBe(1);
  });

  it("names a merge that stopped half way", async () => {
    commit(made.path, "cart.ts", "mine\n");
    commit(sandbox.repo, "cart.ts", "theirs\n");
    expect(() => git(made.path, "merge", "-q", "main")).toThrow();
    expect((await inspect()).operation).toBe("merge");
  });

  it("names a rebase that stopped half way", async () => {
    commit(made.path, "cart.ts", "mine\n");
    commit(sandbox.repo, "cart.ts", "theirs\n");
    expect(() => git(made.path, "rebase", "-q", "main")).toThrow();
    expect(await inspect()).toMatchObject({ operation: "rebase", branch: null });
  });

  it("reports a file replacing a skipped gitlink", async () => {
    const head = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "update-index", "--add", "--cacheinfo", `160000,${head},lib`);
    git(made.path, "commit", "-qm", "gitlink");
    git(made.path, "update-index", "--skip-worktree", "lib");
    write(made.path, "lib", "mine");
    expect((await inspect()).changed).toContain("lib");
  });

  it("does not run the populated submodule's own clean filter", async () => {
    git(made.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sandbox.remote, "lib");
    git(made.path, "commit", "-qm", "add lib");
    const lib = join(made.path, "lib");
    git(lib, "config", "filter.example.clean", "touch ran-filter && cat");
    write(lib, ".gitattributes", "*.ts filter=example");
    write(lib, "cart.ts", "export const total = 1;\n");
    utimesSync(join(lib, "cart.ts"), 100, 100);
    expect((await inspect()).submodules).toContain("lib");
    expect(existsSync(join(lib, "ran-filter"))).toBe(false);
  });

  it("lists a submodule that has been checked out", async () => {
    git(made.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sandbox.remote, "lib");
    git(made.path, "commit", "-qm", "add lib");
    git(made.path, "push", "-q", "origin", "topic");
    expect((await inspect()).submodules).toEqual(["lib"]);
  });

  it.each([
    ["a new commit", (inner: string) => commit(inner, "b.txt", "two\n")],
    ["a new stash", (inner: string) => {
      write(inner, "a.txt", "stashed\n");
      git(inner, "stash", "-q");
    }],
    ["an edit", (inner: string) => write(inner, "a.txt", "edited\n")],
  ])("changes the fingerprint when a repository inside gets %s", async (_name, change) => {
    const inner = join(made.path, "vendor/lib");
    mkdirSync(inner, { recursive: true });
    git(inner, "init", "-q", "-b", "main");
    commit(inner, "a.txt", "one\n");
    const before = (await inspect()).fingerprint;
    expect((await inspect()).fingerprint).toBe(before);
    change(inner);
    expect((await inspect()).fingerprint).not.toBe(before);
  });

  it("changes the fingerprint when an already edited submodule is edited again", async () => {
    git(made.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sandbox.remote, "lib");
    git(made.path, "commit", "-qm", "add lib");
    write(join(made.path, "lib"), "cart.ts", "one\n");
    const before = (await inspect()).fingerprint;
    expect((await inspect()).fingerprint).toBe(before);
    write(join(made.path, "lib"), "cart.ts", "two\n");
    expect((await inspect()).fingerprint).not.toBe(before);
  });

  it("lists files written into a submodule folder that was never checked out", async () => {
    const head = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "update-index", "--add", "--cacheinfo", `160000,${head},lib`);
    git(made.path, "commit", "-qm", "gitlink");
    mkdirSync(join(made.path, "lib"));
    expect((await inspect()).untracked).toEqual([]);
    write(made.path, "lib/deep/notes.txt", "mine\n");
    symlinkSync(sandbox.dir, join(made.path, "lib/out"));
    expect((await inspect()).untracked).toEqual(["lib/deep/notes.txt", "lib/out"]);
  });

  it("does not follow a link above a submodule folder", async () => {
    write(sandbox.dir, "outside/Documents/private.pdf", "mine\n");
    const head = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "update-index", "--add", "--cacheinfo", `160000,${head},a/Documents`);
    symlinkSync(join(sandbox.dir, "outside"), join(made.path, "a"));
    const found = await inspect();
    expect(found.untracked).toEqual(["a"]);
    expect(found.submodules).toEqual([]);
  });

  it("lists a removed submodule that shares a parent folder with a present one", async () => {
    for (const path of ["libs/a", "libs/b"]) {
      git(made.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sandbox.remote, path);
    }
    git(made.path, "commit", "-qm", "two libs");
    git(made.path, "rm", "-qf", "libs/b");
    git(made.path, "commit", "-qm", "drop one");
    expect((await inspect()).submodules).toEqual(["libs/a", "libs/b"]);
  });

  it("sees an edit even when git is told not to trust file times", async () => {
    git(sandbox.repo, "config", "core.trustctime", "false");
    git(sandbox.repo, "config", "core.checkStat", "minimal");
    const file = join(made.path, "cart.ts");
    // Old enough that git does not read the file again just because the index is as new.
    const then = new Date(Date.now() - 60_000);
    utimesSync(file, then, then);
    git(made.path, "status");
    // Git compares change times in whole seconds.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    write(made.path, "cart.ts", "export const total = 1;\n");
    utimesSync(file, then, then);
    expect((await inspect()).changed).toEqual(["cart.ts"]);
  });

  it("runs no diff program that the repository configures", async () => {
    const marker = join(sandbox.dir, "ran");
    write(sandbox.repo, ".git/info/attributes", "cart.ts diff=evil\n");
    commit(made.path, "cart.ts", "mine\n");
    git(sandbox.repo, "config", "diff.evil.command", `touch '${marker}' #`);
    git(sandbox.repo, "config", "diff.evil.trustExitCode", "true");
    await inspect();
    expect(existsSync(marker)).toBe(false);
  });

  it("lists another repository inside the folder, ignored or not", async () => {
    mkdirSync(join(made.path, "node_modules/tool"), { recursive: true });
    git(join(made.path, "node_modules/tool"), "init", "-q");
    expect((await inspect()).nested).toEqual(["node_modules/tool"]);
  });

  it("does not look behind a link that leads elsewhere", async () => {
    mkdirSync(join(sandbox.dir, "elsewhere/repo"), { recursive: true });
    git(join(sandbox.dir, "elsewhere/repo"), "init", "-q");
    symlinkSync(join(sandbox.dir, "elsewhere"), join(made.path, "link"));
    expect(await inspect()).toMatchObject({ untracked: ["link"], nested: [] });
  });

  it("says when the worktree is locked", async () => {
    git(sandbox.repo, "worktree", "lock", made.path);
    expect((await inspect()).locked).toBe(true);
  });

  it("is not misled by git variables in the daemon's environment", async () => {
    write(made.path, "idea.md", "idea\n");
    process.env["GIT_DIR"] = join(sandbox.repo, ".git");
    process.env["GIT_WORK_TREE"] = sandbox.repo;
    try {
      expect(await inspect()).toMatchObject({ branch: "topic", untracked: ["idea.md"] });
    } finally {
      delete process.env["GIT_DIR"];
      delete process.env["GIT_WORK_TREE"];
    }
  });

  it("runs no merge driver that the repository configures", async () => {
    const marker = join(sandbox.dir, "ran");
    git(sandbox.repo, "config", "merge.evil.driver", `touch '${marker}'`);
    write(sandbox.repo, ".git/info/attributes", "*.ts merge=evil\n");
    commit(made.path, "cart.ts", "mine\n");
    commit(sandbox.repo, "cart.ts", "theirs\n");
    git(sandbox.repo, "push", "-q", "origin", "main");
    expect((await inspect()).unpushed.count).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });

  describe("cannot say, so fails", () => {
    it("when a folder inside cannot be read", async () => {
      mkdirSync(join(made.path, "closed"));
      write(made.path, "closed/file", "x\n");
      chmodSync(join(made.path, "closed"), 0o000);
      try {
        await expect(inspect()).rejects.toThrow(WorktreeUnreadableError);
      } finally {
        chmodSync(join(made.path, "closed"), 0o755);
      }
    });

    it("when git cannot read an ignore file inside", async () => {
      write(made.path, "notes/.gitignore", "*.key\n");
      write(made.path, "notes/api.key", "secret\n");
      chmodSync(join(made.path, "notes/.gitignore"), 0o000);
      try {
        await expect(inspect()).rejects.toThrow(WorktreeUnreadableError);
      } finally {
        chmodSync(join(made.path, "notes/.gitignore"), 0o644);
      }
    });

    it("when the repository was moved", async () => {
      renameSync(sandbox.repo, join(sandbox.dir, "moved"));
      await expect(inspect()).rejects.toThrow(WorktreeUnreadableError);
    });

    it("when the folder now belongs to a repository around it", async () => {
      rmSync(join(made.path, ".git"));
      git(sandbox.dir, "init", "-q");
      await expect(inspect()).rejects.toThrow(WorktreeUnreadableError);
    });

    it("when the folder is gone", async () => {
      rmSync(made.path, { recursive: true });
      await expect(inspect()).rejects.toThrow(WorktreeUnreadableError);
    });
  });

  describe("fingerprint", () => {
    it("stays the same while only ignored files change", async () => {
      write(made.path, ".env", "KEY=1\n");
      const before = (await inspect()).fingerprint;
      write(made.path, ".env", "KEY=other\n");
      write(made.path, "node_modules/a.js", "1\n");
      expect((await inspect()).fingerprint).toBe(before);
    });

    it.each([
      ["a changed file is edited again", () => write(made.path, "cart.ts", "edited twice\n")],
      ["an untracked file appears", () => write(made.path, "more.md", "x\n")],
      ["a commit is made", () => commit(made.path, "x.ts", "x\n")],
      ["something is staged", () => git(made.path, "add", "cart.ts")],
    ])("changes when %s", async (_name, change) => {
      write(made.path, "cart.ts", "edited\n");
      const before = (await inspect()).fingerprint;
      change();
      expect((await inspect()).fingerprint).not.toBe(before);
    });
  });
});
