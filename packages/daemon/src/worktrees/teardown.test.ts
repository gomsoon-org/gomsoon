import { join } from "node:path";
import { git, makeSandbox, useTestGitConfig, write } from "./test-support.js";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { WorkspaceWorktreeSchema } from "@gomsoon/protocol";
import { planCleanup, runCleanup } from "./teardown.js";

it("does not accept an attempt without an explanation", () => {
  expect(WorkspaceWorktreeSchema.safeParse({
    commonDir: "/repo", base: null, baseCommit: null,
    teardownAttempt: { id: "attempt", hash: "hash", message: "" },
  }).success).toBe(false);
});

it("stops waiting at the deadline even when the shell ignores TERM", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValueOnce(now).mockReturnValueOnce(now + 59_800);
  try {
    const start = performance.now();
    await expect(runCleanup(tmpdir(), ["trap '' TERM; sleep 2"], {}, "/bin/sh"))
      .rejects.toThrow("timed out");
    expect(performance.now() - start).toBeLessThan(1500);
  } finally {
    clock.mockRestore();
  }
});

it("never borrows a sibling's teardown from a bare repository", async () => {
  const restore = useTestGitConfig();
  const sandbox = makeSandbox();
  try {
    const sibling = join(sandbox.dir, "a");
    const cwd = join(sandbox.dir, "b");
    git(sandbox.remote, "worktree", "add", "--detach", sibling, "main");
    git(sandbox.remote, "worktree", "add", "--detach", cwd, "main");
    write(sibling, "gomsoon.json", JSON.stringify({ worktree: { teardown: "false" } }));
    expect(await planCleanup({ cwd })).toBeUndefined();
  } finally {
    restore();
    sandbox.remove();
  }
});
