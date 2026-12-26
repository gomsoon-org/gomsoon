import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, type CreatedWorktree } from "./create.js";
import {
  NestedWorktreeError,
  NotConfirmedError,
  NotOwnedError,
  RepositoryInUseError,
  WorktreeLockedError,
  WorktreeUnreadableError,
} from "./errors.js";
import { holdsWork, inspectWorktree } from "./inspect.js";
import { removeWorktree } from "./remove.js";
import { commit, git, makeSandbox, shimGit, useTestGitConfig, write, type Sandbox } from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;
let made: CreatedWorktree;
beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());

const create = (name: string) =>
  createWorktree({
    cwd: sandbox.repo,
    root: sandbox.root,
    branch: { kind: "new", name },
    ownerId: "owner",
  });

beforeEach(async () => {
  sandbox = makeSandbox();
  made = await create("topic");
});
afterEach(() => sandbox.remove());

const remove = (worktree: CreatedWorktree = made, confirmed?: string) =>
  removeWorktree(worktree, { confirmed, mayDiscard: (found) => !holdsWork(found) });

const fingerprint = async () =>
  (await inspectWorktree(made.path, { baseCommit: made.baseCommit, baseRef: made.base }))
    .fingerprint;

describe("removeWorktree", () => {
  /** Every commit that something in the repository still holds on to. */
  const held = () => git(sandbox.repo, "rev-list", "--all").split("\n");

  it("keeps a reftable reflog entry after switching to an unborn branch", async () => {
    const repo = join(sandbox.dir, "table");
    // Older Git versions only have the files backend. Run the same retention check there.
    const format = git(sandbox.repo, "rev-parse", "--show-ref-format").trim();
    const options = format === "--show-ref-format" ? [] : ["--ref-format=reftable"];
    git(sandbox.dir, "init", "-q", ...options, "-b", "main", repo);
    if (options.length) expect(git(repo, "rev-parse", "--show-ref-format").trim()).toBe("reftable");
    commit(repo, "file", "base");
    const tree = await createWorktree({
      cwd: repo, root: sandbox.root, branch: { kind: "new", name: "table-topic" }, ownerId: "owner",
    });
    git(tree.path, "checkout", "-q", "--detach");
    commit(tree.path, "file", "new work");
    const oid = git(tree.path, "rev-parse", "HEAD").trim();
    git(tree.path, "switch", "-q", "--orphan", "fresh");
    commit(repo, "file", "unrelated work");
    const unrelated = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "reset", "--keep", "HEAD^");
    await removeWorktree(tree, { force: true, mayDiscard: () => false });
    const kept = git(repo, "rev-list", "--all").split("\n");
    expect(kept).toContain(oid);
    expect(kept).not.toContain(unrelated);
  });

  it("keeps commits that only the worktree's own reflog and refs hold", async () => {
    git(made.path, "checkout", "-q", "--detach");
    commit(made.path, "cart.ts", "detached\n", "detached work");
    const detached = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "checkout", "-q", "topic");
    const tree = git(made.path, "rev-parse", "HEAD^{tree}").trim();
    const marked = git(made.path, "commit-tree", tree, "-p", "HEAD", "-m", "marked").trim();
    git(made.path, "update-ref", "refs/worktree/mine", marked);

    await remove();
    expect(existsSync(made.path)).toBe(false);
    expect(held()).toContain(detached);
    expect(held()).toContain(marked);
  });

  it("is not stopped by a file named after one of the worktree's own commits", async () => {
    git(made.path, "checkout", "-q", "--detach");
    commit(made.path, "cart.ts", "detached\n", "detached work");
    const detached = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, "checkout", "-q", "topic");
    write(made.path, detached, "notes\n");

    await removeWorktree(made, { force: true, mayDiscard: () => false });
    expect(existsSync(made.path)).toBe(false);
    expect(held()).toContain(detached);
  });

  it.each([
    ["switching to a branch with no commit yet", true, ["switch", "-q", "--orphan", "fresh"]],
    ["deleting the branch it stands on", false, ["update-ref", "-d", "HEAD"]],
  ])("keeps earlier commits after %s", async (_name, detach, step) => {
    if (detach) git(made.path, "checkout", "-q", "--detach");
    commit(made.path, "cart.ts", "mine\n", "earlier work");
    const earlier = git(made.path, "rev-parse", "HEAD").trim();
    git(made.path, ...step);

    await removeWorktree(made, { force: true, mayDiscard: () => false });
    expect(existsSync(made.path)).toBe(false);
    expect(held()).toContain(earlier);
  });

  it("is not stopped by a repository pointer that git would not have written", async () => {
    // A tracked fake: its `gitdir` is a link to a file that names a folder outside.
    const outside = join(sandbox.dir, "outside");
    write(outside, ".git", "");
    write(sandbox.dir, "pointer", `${join(outside, ".git")}\n`);
    write(made.path, "x/HEAD", "ref: refs/heads/main\n");
    mkdirSync(join(made.path, "x/worktrees/a"), { recursive: true });
    symlinkSync(join(sandbox.dir, "pointer"), join(made.path, "x/worktrees/a/gitdir"));

    await removeWorktree(made, { force: true, mayDiscard: () => false });
    expect(existsSync(made.path)).toBe(false);
  });

  it("keeps a repository that a locked worktree, now out of reach, depends on", async () => {
    const inner = join(made.path, "node_modules/inner");
    mkdirSync(inner, { recursive: true });
    git(inner, "init", "-q", "-b", "main");
    commit(inner, "a.txt", "a\n");
    const drive = join(sandbox.dir, "drive");
    git(inner, "worktree", "add", "-q", "-b", "elsewhere", drive);
    git(inner, "worktree", "lock", drive);
    rmSync(drive, { recursive: true });

    const refusal = await removeWorktree(made, { force: true, mayDiscard: () => false }).catch(
      (error: Error) => error,
    );
    expect(refusal).toBeInstanceOf(RepositoryInUseError);
    expect((refusal as Error).message).not.toContain(drive);
    expect(existsSync(inner)).toBe(true);
  });

  it("removes a worktree whose git folder holds an empty modules folder", async () => {
    mkdirSync(join(git(made.path, "rev-parse", "--absolute-git-dir").trim(), "modules"));
    expect(await remove()).toMatchObject({ removed: true });
  });

  it("says nothing was removed when git refuses to protect new work", async () => {
    const late = join(made.path, "late.txt");
    const undo = shimGit(sandbox.dir, "worktree remove", `echo late > '${late}'`);
    try {
      await expect(remove()).rejects.toThrow(/^Nothing was removed/);
    } finally {
      undo();
    }
    expect(existsSync(late)).toBe(true);
  });

  it("keeps the edits a stopped rebase had set aside", async () => {
    commit(made.path, "cart.ts", "mine\n");
    commit(sandbox.repo, "cart.ts", "theirs\n");
    write(made.path, ".gitignore", "node_modules/\n.env\nlater\n");
    expect(() => git(made.path, "-c", "rebase.autostash=true", "rebase", "-q", "main")).toThrow();
    const gitDir = git(made.path, "rev-parse", "--absolute-git-dir").trim();
    const aside = readFileSync(join(gitDir, "rebase-merge/autostash"), "utf8").trim();

    await removeWorktree(made, { force: true, mayDiscard: () => false });
    expect(held()).toContain(aside);
  });

  it.each(["vendor/lib", "node_modules/lib"])(
    "never removes a repository that another worktree depends on (%s)",
    async (inside) => {
      git(sandbox.dir, "clone", "-q", sandbox.remote, join(made.path, inside));
      const outside = join(sandbox.dir, "depends");
      git(join(made.path, inside), "worktree", "add", "-q", "-b", "other", outside);
      await expect(
        removeWorktree(made, { force: true, mayDiscard: () => true }),
      ).rejects.toThrow(outside);
      expect(git(outside, "status", "--porcelain")).toBe("");
    },
  );

  it("never removes another repository's worktree that stands where a submodule would", async () => {
    git(made.path, "update-index", "--add", "--cacheinfo", `160000,${git(made.path, "rev-parse", "HEAD").trim()},lib`);
    git(made.path, "commit", "-qm", "gitlink");
    const other = join(sandbox.dir, "other");
    git(sandbox.dir, "clone", "-q", sandbox.remote, other);
    git(other, "worktree", "add", "-q", "-b", "beside", join(made.path, "lib"));
    write(made.path, "lib/mine.txt", "unsaved\n");

    await expect(removeWorktree(made, { force: true, mayDiscard: () => true })).rejects.toThrow(
      NestedWorktreeError,
    );
    expect(existsSync(join(made.path, "lib/mine.txt"))).toBe(true);
  });

  it("does not name a folder that only a repository's own file points at", async () => {
    write(sandbox.dir, "Documents/.localized", "");
    write(made.path, "x/HEAD", "ref: refs/heads/main\n");
    write(made.path, "x/worktrees/a/gitdir", `${join(sandbox.dir, "Documents/.localized")}\n`);

    const refusal = await removeWorktree(made, { force: true, mayDiscard: () => false }).catch(
      (error: Error) => error,
    );
    expect(refusal).toBeInstanceOf(RepositoryInUseError);
    expect((refusal as Error).message).not.toContain("Documents");
  });

  it("never removes another repository's worktree nested inside an inner repository", async () => {
    const inner = join(made.path, "node_modules/inner");
    mkdirSync(inner, { recursive: true });
    git(inner, "init", "-q", "-b", "main");
    const other = join(sandbox.dir, "other");
    git(sandbox.dir, "clone", "-q", sandbox.remote, other);
    git(other, "worktree", "add", "-q", "-b", "beside", join(inner, "lib"));
    write(inner, "lib/mine.txt", "unsaved\n");

    await expect(removeWorktree(made, { force: true, mayDiscard: () => true })).rejects.toThrow(
      NestedWorktreeError,
    );
    expect(existsSync(join(inner, "lib/mine.txt"))).toBe(true);
  });

  it("removes a worktree that holds a file called HEAD", async () => {
    write(made.path, "HEAD", "notes\n");
    await removeWorktree(made, { force: true, mayDiscard: () => false });
    expect(existsSync(made.path)).toBe(false);
  });

  it("keeps another repository's worktree whose git folder cannot be looked into", async () => {
    const inner = join(made.path, "node_modules/inner");
    mkdirSync(inner, { recursive: true });
    git(inner, "init", "-q", "-b", "main");
    const other = join(sandbox.dir, "other");
    git(sandbox.dir, "clone", "-q", sandbox.remote, other);
    git(other, "worktree", "add", "-q", "-b", "beside", join(inner, "lib"));
    const record = join(other, ".git/worktrees/lib");
    chmodSync(record, 0o600);
    try {
      await expect(removeWorktree(made, { force: true, mayDiscard: () => true })).rejects.toThrow(
        NestedWorktreeError,
      );
    } finally {
      chmodSync(record, 0o700);
    }
    expect(existsSync(join(inner, "lib"))).toBe(true);
  });

  it("says what to do when part of the folder cannot be deleted", async () => {
    write(made.path, "node_modules/kept/file", "1\n");
    chmodSync(join(made.path, "node_modules/kept"), 0o500);
    try {
      await expect(remove()).rejects.toThrow(/Look at it before you delete it/);
    } finally {
      chmodSync(join(made.path, "node_modules/kept"), 0o700);
    }
  });

  it("removes a worktree with nothing to lose and keeps its branch", async () => {
    const other = await create("other");
    write(made.path, "cart.ts", "stashed\n");
    git(made.path, "stash", "push", "-qm", "later");

    expect(await remove()).toEqual({ removed: true, keptRefs: [] });
    expect(existsSync(made.path)).toBe(false);
    expect(git(sandbox.repo, "branch", "--list", "topic").trim()).toBe("topic");
    expect(git(sandbox.repo, "stash", "list")).toContain("later");
    expect(existsSync(join(other.path, "cart.ts"))).toBe(true);
    expect(git(sandbox.repo, "worktree", "list")).not.toContain(made.path);
  });

  it.each([
    ["an uncommitted change", () => write(made.path, "cart.ts", "mine\n")],
    ["an untracked file", () => write(made.path, "idea.md", "mine\n")],
    ["an unpushed commit", () => commit(made.path, "cart.ts", "mine\n")],
  ])("asks before removing %s, and removes it once confirmed", async (_name, work) => {
    work();
    await expect(remove()).rejects.toThrow(NotConfirmedError);
    expect(existsSync(made.path)).toBe(true);

    expect(await remove(made, await fingerprint())).toMatchObject({ removed: true });
    expect(existsSync(made.path)).toBe(false);
  });

  it("removes ignored files along with the folder without asking", async () => {
    write(made.path, ".env", "KEY=1\n");
    write(made.path, "node_modules/a.js", "1\n");
    expect(await remove()).toMatchObject({ removed: true });
    expect(existsSync(made.path)).toBe(false);
  });

  it("removes whatever is there when forced", async () => {
    write(made.path, "idea.md", "mine\n");
    expect(await removeWorktree(made, { force: true, mayDiscard: () => false })).toMatchObject({
      removed: true,
    });
  });

  it("asks about untracked files even when the repository hides them", async () => {
    git(sandbox.repo, "config", "status.showUntrackedFiles", "no");
    write(made.path, "idea.md", "mine\n");
    await expect(remove()).rejects.toThrow(NotConfirmedError);
    expect(readFileSync(join(made.path, "idea.md"), "utf8")).toBe("mine\n");
  });

  it("asks again when something changed after the confirmation", async () => {
    write(made.path, "idea.md", "mine\n");
    const agreed = await fingerprint();
    write(made.path, "later.md", "newer\n");
    await expect(remove(made, agreed)).rejects.toThrow(NotConfirmedError);
    expect(existsSync(join(made.path, "later.md"))).toBe(true);
  });

  it("keeps commits that no branch would hold on to", async () => {
    git(made.path, "checkout", "-q", "--detach");
    commit(made.path, "cart.ts", "detached\n");
    const head = git(made.path, "rev-parse", "HEAD").trim();

    const result = await remove(made, await fingerprint());
    expect(result.keptRefs).toEqual([`refs/gomsoon/kept/${head}`]);
    expect(git(sandbox.repo, "rev-parse", result.keptRefs[0]!).trim()).toBe(head);
  });

  it("removes the link, not what a link inside points to", async () => {
    write(sandbox.dir, "shared/data.txt", "keep\n");
    symlinkSync(join(sandbox.dir, "shared"), join(made.path, "shared"));
    await remove(made, await fingerprint());
    expect(existsSync(made.path)).toBe(false);
    expect(readFileSync(join(sandbox.dir, "shared/data.txt"), "utf8")).toBe("keep\n");
  });

  it("does nothing when the folder is already gone", async () => {
    rmSync(made.path, { recursive: true });
    expect(await remove()).toEqual({ removed: false, keptRefs: [] });
    expect(git(sandbox.repo, "worktree", "list", "--porcelain")).toContain(made.path);
  });

  describe("never removes", () => {
    it("a locked worktree, even when confirmed", async () => {
      git(sandbox.repo, "worktree", "lock", made.path);
      await expect(remove(made, await fingerprint())).rejects.toThrow(WorktreeLockedError);
      expect(existsSync(made.path)).toBe(true);
    });

    it("a worktree holding another worktree, even when confirmed", async () => {
      git(sandbox.repo, "worktree", "add", "-q", "-b", "inner", join(made.path, "node_modules/inner"));
      await expect(remove(made, await fingerprint())).rejects.toThrow(NestedWorktreeError);
      expect(existsSync(join(made.path, "node_modules/inner/cart.ts"))).toBe(true);
    });

    it("a worktree someone else made", async () => {
      const path = join(sandbox.dir, "by-hand");
      git(sandbox.repo, "worktree", "add", "-q", "-b", "by-hand", path);
      await expect(remove({ ...made, path })).rejects.toThrow(NotOwnedError);
      expect(existsSync(path)).toBe(true);
    });

    it("the repository's own checkout", async () => {
      await expect(remove({ ...made, path: sandbox.repo })).rejects.toThrow(NotOwnedError);
      expect(existsSync(join(sandbox.repo, "cart.ts"))).toBe(true);
    });

    it("a worktree made again by hand where ours was", async () => {
      git(sandbox.repo, "worktree", "remove", made.path);
      git(sandbox.repo, "worktree", "add", "-q", made.path, "topic");
      await expect(remove()).rejects.toThrow(NotOwnedError);
      expect(existsSync(made.path)).toBe(true);
    });

    it("a worktree made for another workspace", async () => {
      await expect(remove({ ...made, ownerId: "someone" })).rejects.toThrow(NotOwnedError);
      expect(existsSync(made.path)).toBe(true);
    });

    it("what a link put in the folder's place leads to", async () => {
      const moved = join(sandbox.dir, "moved-worktree");
      renameSync(made.path, moved);
      symlinkSync(moved, made.path);
      await expect(remove()).rejects.toThrow(NotOwnedError);
      expect(existsSync(join(moved, "cart.ts"))).toBe(true);
    });

    it("a folder whose repository was moved", async () => {
      const agreed = await fingerprint();
      renameSync(sandbox.repo, join(sandbox.dir, "moved"));
      await expect(remove(made, agreed)).rejects.toThrow(WorktreeUnreadableError);
      expect(existsSync(join(made.path, "cart.ts"))).toBe(true);
    });

    it("a folder it cannot look through, even when confirmed", async () => {
      write(made.path, "closed/file", "x\n");
      const agreed = await fingerprint();
      chmodSync(join(made.path, "closed"), 0o000);
      try {
        await expect(remove(made, agreed)).rejects.toThrow(WorktreeUnreadableError);
        expect(existsSync(join(made.path, "cart.ts"))).toBe(true);
      } finally {
        chmodSync(join(made.path, "closed"), 0o755);
      }
    });
  });
});
