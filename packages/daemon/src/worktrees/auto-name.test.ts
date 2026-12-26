import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, type CreatedWorktree } from "./create.js";
import { commit, git, makeSandbox, useTestGitConfig, type Sandbox } from "./test-support.js";
import { renamePlaceholder } from "./auto-name.js";

let restore: () => void;
let sandbox: Sandbox;
let made: CreatedWorktree;
const original = "quiet-seoul";
beforeAll(() => { restore = useTestGitConfig(); });
afterAll(() => restore());
beforeEach(async () => {
  sandbox = makeSandbox();
  made = await createWorktree({
    cwd: sandbox.repo, root: sandbox.root, ownerId: "workspace",
    branch: { kind: "new", name: original },
  });
});
afterEach(() => sandbox.remove());

function rename(generate: () => Promise<string>) {
  return renamePlaceholder(made, original, generate, new AbortController().signal);
}

describe("the first message in a worktree", () => {
  it("suffixes a name already used as a branch directory", async () => {
    git(made.path, "branch", "search/api");
    await rename(async () => "search");
    expect(git(made.path, "branch", "--show-current").trim()).toBe("search-2");
  });

  it("does not run repository hooks while renaming", async () => {
    const marker = join(sandbox.dir, "called");
    git(made.path, "config", "hook.test.event", "reference-transaction");
    git(made.path, "config", "hook.test.command", `touch '${marker}'`);
    expect(await rename(async () => "fix-login")).toBe("fix-login");
    expect(existsSync(marker)).toBe(false);
  });

  it("skips local and remote collisions without touching those branches", async () => {
    git(made.path, "branch", "fix-login");
    git(made.path, "push", "-q", sandbox.remote, "HEAD:refs/heads/fix-login-2");
    await rename(async () => "fix-login");
    expect(git(made.path, "branch", "--show-current").trim()).toBe("fix-login-3");
    expect(git(made.path, "rev-parse", "fix-login").trim()).toBe(made.baseCommit);
    expect(git(sandbox.remote, "rev-parse", "fix-login-2").trim()).toBe(made.baseCommit);
  });

  it.each(["commit", "push", "push-url", "switch", "offline", "upstream", "tracking"])(
    "preserves the branch on %s during generation", async (change) => {
      await rename(async () => {
        const at = (...args: string[]) => git(made.path, ...args);
        if (change === "commit") commit(made.path, "first", "done");
        if (change === "push") at("push", "-q", sandbox.remote, original);
        if (change === "push-url") {
          at("remote", "set-url", "--push", "origin", sandbox.remote);
          at("remote", "set-url", "origin", sandbox.repo);
          at("push", "-q", sandbox.remote, original);
        }
        if (change === "switch") at("switch", "-qc", "mine");
        if (change === "offline") at("remote", "add", "other", sandbox.dir + "/missing");
        if (change === "upstream") at("branch", "-u", "origin/main");
        if (change === "tracking") at("update-ref", "refs/remotes/origin/" + original, "HEAD");
        return "fix-login";
      });
      expect(git(made.path, "branch", "--show-current").trim()).toBe(change === "switch" ? "mine" : original);
      expect(git(made.path, "branch", "--list", "fix-login")).toBe("");
      expect(git(made.path, "branch", "--list", original)).toContain(original);
    },
  );

  it("leaves a manually recreated branch with the same name and tip alone", async () => {
    await rename(async () => {
      git(made.path, "branch", "-m", "saved");
      git(made.path, "switch", "-qc", original);
      return "fix-login";
    });
    expect(git(made.path, "branch", "--show-current").trim()).toBe(original);
  });

  it("keeps the original after cancellation", async () => {
    const job = new AbortController();
    await renamePlaceholder(made, original, async () => {
      job.abort();
      return "fix-login";
    }, job.signal);
    expect(git(made.path, "branch", "--show-current").trim()).toBe(original);
  });

  it("refuses a different owner and an invalid answer", async () => {
    await renamePlaceholder({ ...made, ownerId: "other" }, original, async () => "fix-login", new AbortController().signal);
    await rename(async () => "--force");
    expect(git(made.path, "branch", "--show-current").trim()).toBe(original);
  });
});
