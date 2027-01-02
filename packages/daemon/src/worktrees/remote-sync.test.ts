import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RemoteSync } from "./remote-sync.js";
import { git, makeSandbox, shimGit, useTestGitConfig, type Sandbox } from "./test-support.js";

let restoreEnv: () => void;
let sandbox: Sandbox;

beforeAll(() => {
  restoreEnv = useTestGitConfig();
});
afterAll(() => restoreEnv());

beforeEach(() => {
  sandbox = makeSandbox();
});
afterEach(() => {
  sandbox.remove();
});

async function waitFor(probe: () => boolean, label: string, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("RemoteSync", () => {
  it("aborts and awaits an in-flight background fetch before close() resolves", async () => {
    const started = join(sandbox.dir, "fetch-started");
    const lateWrite = join(sandbox.dir, "fetch-wrote-late");
    const undo = shimGit(
      sandbox.dir,
      "fetch --quiet",
      `touch '${started}'; sleep 0.4; touch '${lateWrite}'; exit 0`,
    );
    try {
      const commonDir = git(sandbox.repo, "rev-parse", "--git-common-dir").trim();
      const sync = new RemoteSync();
      const refreshing = sync.refresh(sandbox.repo, commonDir, "origin/main", "background");
      await waitFor(() => existsSync(started), "git fetch to start");

      await sync.close();
      await refreshing;

      // If close() aborted and waited for the child process, the delayed write never runs.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(lateWrite)).toBe(false);
    } finally {
      undo();
    }
  });
});
