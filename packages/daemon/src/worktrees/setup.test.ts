/** Reading the files a repository asks Gomsoon to act on, which a clone controls. */
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyIncluded } from "./include.js";
import { readCommands } from "./setup.js";
import { git, makeSandbox, useTestGitConfig, write, type Sandbox } from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;
beforeEach(() => {
  restoreEnv = useTestGitConfig();
  sandbox = makeSandbox();
});
afterEach(() => {
  sandbox.remove();
  restoreEnv();
});

const SECRET = JSON.stringify({ worktree: { setup: "echo from-outside" } });

describe("repository files", () => {
  it("identifies a setup list by its whole hash", async () => {
    write(sandbox.repo, "gomsoon.json", SECRET);
    expect((await readCommands(sandbox.repo))?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not follow a link put where a setup file belongs", async () => {
    write(sandbox.dir, "outside", `not json ${SECRET}`);
    symlinkSync(join(sandbox.dir, "outside"), join(sandbox.repo, "gomsoon.json"));
    await expect(readCommands(sandbox.repo)).rejects.toThrow("not a regular file");
  });

  it("does not put a file's content into its error", async () => {
    write(sandbox.repo, "gomsoon.json", "hunter2 is not json");
    await expect(readCommands(sandbox.repo)).rejects.toThrow(/^gomsoon\.json is not valid JSON$/);
  });

  it("refuses a setup file too large to be one", async () => {
    write(sandbox.repo, "gomsoon.json", " ".repeat(100_000) + SECRET);
    await expect(readCommands(sandbox.repo)).rejects.toThrow("too large");
  });

  it("does not follow a linked list of files to copy", async () => {
    write(sandbox.repo, ".env", "KEY=1\n");
    write(sandbox.dir, "outside", ".env\n");
    symlinkSync(join(sandbox.dir, "outside"), join(sandbox.repo, ".worktreeinclude"));
    const target = join(sandbox.dir, "target");
    git(sandbox.repo, "worktree", "add", "-q", "--detach", target);
    const { copied, warnings } = await copyIncluded(sandbox.repo, target);
    expect(copied).toEqual([]);
    expect(warnings.join()).toContain("not a regular file");
    expect(existsSync(join(target, ".env"))).toBe(false);
  });
});

it("reads each lifecycle phase independently of errors in the other", async () => {
  for (const phase of ["setup", "teardown"] as const) {
    const other = phase === "setup" ? "teardown" : "setup";
    write(sandbox.repo, "gomsoon.json", JSON.stringify({ worktree: { [phase]: "true", [other]: 42 } }));
    expect((await readCommands(sandbox.repo, phase))?.commands).toEqual(["true"]);
    await expect(readCommands(sandbox.repo, other)).rejects.toThrow(`worktree.${other}`);
  }
});
