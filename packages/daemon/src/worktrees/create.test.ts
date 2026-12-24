import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createWorktree } from "./create.js";
import { BranchExistsError, BranchInUseError, InvalidBranchError } from "./errors.js";
import { describeGit } from "./describe.js";
import { listBranches, listWorktrees } from "./repository.js";
import { commit, git, makeSandbox, useTestGitConfig, write, type Sandbox } from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;
beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());
beforeEach(() => {
  sandbox = makeSandbox();
});
afterEach(() => sandbox.remove());

const create = (branch: string, more: { base?: string; cwd?: string } = {}) =>
  createWorktree({
    cwd: more.cwd ?? sandbox.repo,
    root: sandbox.root,
    branch: { kind: "new", name: branch, base: more.base },
    ownerId: `owner-${branch}`,
  });

describe("createWorktree", () => {
  it("puts a new branch in its own folder and leaves the source checkout alone", async () => {
    write(sandbox.repo, "cart.ts", "work in progress\n");
    const made = await create("fix/total");

    expect(made.path.startsWith(join(sandbox.root, "shop-"))).toBe(true);
    expect(made.branch).toBe("fix/total");
    expect(made.base).toBe("origin/main");
    expect(git(made.path, "branch", "--show-current").trim()).toBe("fix/total");
    expect(readFileSync(join(made.path, "cart.ts"), "utf8")).toBe("export const total = 0;\n");
    expect(readFileSync(join(sandbox.repo, "cart.ts"), "utf8")).toBe("work in progress\n");
    expect(git(sandbox.repo, "branch", "--show-current").trim()).toBe("main");
  });

  it("does not set the base branch as the new branch's upstream", async () => {
    const made = await create("fix/total");
    expect(() => git(made.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toThrow();
  });

  it("lets two worktrees of one repository change the same file independently", async () => {
    const one = await create("one");
    const two = await create("two");
    commit(one.path, "cart.ts", "one\n");
    commit(two.path, "cart.ts", "two\n");

    expect(git(sandbox.repo, "show", "one:cart.ts")).toBe("one\n");
    expect(git(sandbox.repo, "show", "two:cart.ts")).toBe("two\n");
    expect(readFileSync(join(sandbox.repo, "cart.ts"), "utf8")).toBe("export const total = 0;\n");
  });

  it("starts from the chosen base branch", async () => {
    git(sandbox.repo, "checkout", "-qb", "release");
    commit(sandbox.repo, "release.txt", "r\n");
    git(sandbox.repo, "checkout", "-q", "main");

    const made = await create("patch", { base: "release" });
    expect(existsSync(join(made.path, "release.txt"))).toBe(true);
    expect(made.base).toBe("release");
  });

  it("checks out an existing local branch", async () => {
    git(sandbox.repo, "branch", "feature");
    const made = await createWorktree({
      cwd: sandbox.repo,
      root: sandbox.root,
      branch: { kind: "existing", name: "feature" },
      ownerId: "o",
    });
    expect(git(made.path, "branch", "--show-current").trim()).toBe("feature");
    expect(made.base).toBeNull();
  });

  it("makes a tracking branch for a branch that exists only on the remote", async () => {
    git(sandbox.repo, "push", "-q", "origin", "main:theirs");
    git(sandbox.repo, "fetch", "-q");
    const made = await createWorktree({
      cwd: sandbox.repo,
      root: sandbox.root,
      branch: { kind: "existing", name: "origin/theirs" },
      ownerId: "o",
    });
    expect(made.branch).toBe("theirs");
    expect(git(made.path, "rev-parse", "--abbrev-ref", "@{upstream}").trim()).toBe("origin/theirs");
  });

  it("names the folder that already has a branch checked out", async () => {
    await expect(
      createWorktree({
        cwd: sandbox.repo,
        root: sandbox.root,
        branch: { kind: "existing", name: "main" },
        ownerId: "o",
      }),
    ).rejects.toMatchObject({ name: BranchInUseError.name, path: sandbox.repo });
  });

  it("refuses a new branch that already exists", async () => {
    await expect(create("main")).rejects.toThrow(BranchExistsError);
  });

  it.each(["--force", "-x", "a..b", "a b", "HEAD", ""])("refuses the branch name %j", async (name) => {
    await expect(create(name)).rejects.toThrow(InvalidBranchError);
    expect(existsSync(sandbox.root)).toBe(false);
  });

  it("refuses a base that is an option or does not exist", async () => {
    await expect(create("x", { base: "--all" })).rejects.toThrow(InvalidBranchError);
    await expect(create("y", { base: "nope" })).rejects.toThrow(InvalidBranchError);
    expect(git(sandbox.repo, "branch", "--list", "x", "y")).toBe("");
  });

  it("runs no hook or filter that the repository configures", async () => {
    const marker = join(sandbox.dir, "ran");
    const hooks = join(sandbox.repo, "hooks");
    write(sandbox.repo, "hooks/post-checkout", `#!/bin/sh\ntouch '${marker}'\n`);
    git(sandbox.repo, "update-index", "--add", "--chmod=+x", "hooks/post-checkout");
    execMode(join(hooks, "post-checkout"));
    write(sandbox.repo, ".gitattributes", "*.ts filter=evil\n");
    git(sandbox.repo, "add", ".gitattributes");
    git(sandbox.repo, "commit", "-qm", "hooks");
    git(sandbox.repo, "config", "core.hooksPath", hooks);
    git(sandbox.repo, "config", "filter.evil.smudge", `touch '${marker}'; cat`);

    await create("safe", { base: "main" });
    expect(existsSync(marker)).toBe(false);
  });

  it("runs no hook that the repository's config defines", async () => {
    const marker = join(sandbox.dir, "ran");
    for (const event of ["post-checkout", "reference-transaction"]) {
      git(sandbox.repo, "config", "--add", "hook.evil.event", event);
    }
    git(sandbox.repo, "config", "hook.evil.command", `touch '${marker}'`);
    await create("safe");
    expect(existsSync(marker)).toBe(false);
  });

  it("does not let a remote branch's name be read as an option", async () => {
    git(sandbox.repo, "update-ref", "refs/remotes/origin/-m", "HEAD");
    await expect(
      createWorktree({
        cwd: sandbox.repo,
        root: sandbox.root,
        branch: { kind: "existing", name: "origin/-m" },
        ownerId: "owner",
      }),
    ).rejects.toBeInstanceOf(InvalidBranchError);
    expect(git(sandbox.repo, "branch", "--show-current").trim()).toBe("main");
  });

  it("starts from the branch, not from a tag of the same name", async () => {
    const head = git(sandbox.repo, "rev-parse", "origin/main").trim();
    commit(sandbox.repo, "later.txt", "later\n");
    git(sandbox.repo, "tag", "origin/main");
    const made = await create("safe");
    expect(git(made.path, "rev-parse", "HEAD").trim()).toBe(head);
  });

  it("never writes into a folder that is already there", async () => {
    const first = await create("same/name");
    git(first.path, "checkout", "-q", "--detach");
    git(sandbox.repo, "branch", "-D", "same/name");
    const second = await create("same/name");
    expect(second.path).not.toBe(first.path);
  });

  it("groups worktrees made from a subfolder or another worktree under the repository", async () => {
    const first = await create("first");
    mkdirSync(join(first.path, "sub"));
    const second = await create("second", { cwd: join(first.path, "sub") });
    expect(join(second.path, "..")).toBe(join(first.path, ".."));
  });
});

describe("repository", () => {
  it("lists every worktree, whoever made it", async () => {
    const managed = await create("managed");
    const external = join(sandbox.dir, "by-hand");
    git(sandbox.repo, "worktree", "add", "-q", "-b", "by-hand", external);

    const found = await listWorktrees(sandbox.repo);
    expect(found.map((w) => [w.path, w.branch, w.main])).toEqual([
      [sandbox.repo, "main", true],
      [external, "by-hand", false],
      [managed.path, "managed", false],
    ].sort((a, b) => (a[2] === b[2] ? String(a[0]).localeCompare(String(b[0])) : a[2] ? -1 : 1)));
  });

  it("lists branches and the default base", async () => {
    git(sandbox.repo, "branch", "feature");
    expect(await listBranches(sandbox.repo)).toEqual({
      defaultBase: "origin/main",
      local: ["feature", "main"],
      remote: ["origin/main"],
    });
  });

  it("describes a checkout, a worktree and a folder inside one", async () => {
    const made = await create("topic/x");
    mkdirSync(join(made.path, "deep"));
    const repositoryId = join(sandbox.repo, ".git");
    expect(describeGit(sandbox.repo)).toEqual({
      repositoryId,
      repository: "shop",
      branch: "main",
      root: true,
      linked: false,
    });
    expect(describeGit(made.path)).toMatchObject({ repositoryId, branch: "topic/x", linked: true });
    expect(describeGit(join(made.path, "deep"))).toMatchObject({ branch: "topic/x", root: false });
    git(made.path, "checkout", "-q", "--detach");
    expect(describeGit(made.path)?.branch).toBeNull();
    expect(describeGit(sandbox.dir)).toBeUndefined();
  });

  it("describes nothing for a worktree whose repository was moved", async () => {
    const made = await create("topic/x");
    renameSync(sandbox.repo, `${sandbox.repo}-moved`);
    expect(describeGit(made.path)).toBeUndefined();
  });
});

function execMode(file: string): void {
  chmodSync(file, 0o755);
}
