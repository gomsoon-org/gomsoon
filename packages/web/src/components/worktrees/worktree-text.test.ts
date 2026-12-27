import { describe, expect, it } from "vitest";
import {
  ARCHIVE_NEEDS_CONFIRMATION,
  type WorkspaceRemoval,
  type WorktreeOptions,
} from "@gomsoon/protocol";
import { existingBranches, failedArchive, newWorktreeRequest, removalText } from "./worktree-text";

const options: WorktreeOptions = {
  repository: "shop",
  defaultBase: "origin/main",
  local: ["main", "topic"],
  remote: ["origin/main", "origin/review"],
  suggestedName: "quiet-seoul",
  worktrees: [],
};

const removal: WorkspaceRemoval = {
  removesFolder: true,
  needsConfirmation: true,
  confirmation: "a.b",
  branch: "fix/total",
  changed: [],
  untracked: [],
  commits: { count: 0, subjects: [] },
  operation: null,
  submodules: [],
  repositories: [],
  runningChats: 0,
  runningTerminals: 0,
  chats: 2,
};

describe("failedArchive", () => {
  const now = { ...removal, confirmation: "keep.c", removesFolder: false };

  it("passes on why a removal stopped half way, although the folder looks different now", () => {
    const failure = new Error("Not everything could be deleted: delete /w/topic yourself.");
    expect(failedArchive(now, failure)).toEqual({ removal: now, changed: false, failure: failure.message });
  });

  it("only says that things changed when nothing was tried", () => {
    const refusal = new Error(ARCHIVE_NEEDS_CONFIRMATION);
    expect(failedArchive(now, refusal)).toEqual({ removal: now, changed: true, failure: null });
  });
});

describe("newWorktreeRequest", () => {
  it("sends the suggested name when none was typed", () => {
    expect(newWorktreeRequest({ mode: "new", name: " ", base: "", existing: "" }, options)).toEqual({
      branch: { kind: "new", suggestedName: "quiet-seoul", base: "origin/main" },
    });
  });

  it("keeps a typed name even if it matches the suggestion", () => {
    expect(newWorktreeRequest({ mode: "new", name: "quiet-seoul", base: "", existing: "" }, options)).toEqual({
      branch: { kind: "new", name: "quiet-seoul", base: "origin/main" },
    });
  });

  it("sends what was typed and chosen", () => {
    expect(
      newWorktreeRequest({ mode: "new", name: " fix/total ", base: "main", existing: "" }, options),
    ).toEqual({ branch: { kind: "new", name: "fix/total", base: "main" } });
    expect(
      newWorktreeRequest({ mode: "existing", name: "", base: "", existing: "topic" }, options),
    ).toEqual({ branch: { kind: "existing", name: "topic" } });
  });

  it("waits for a branch to be chosen", () => {
    expect(newWorktreeRequest({ mode: "existing", name: "", base: "", existing: "" }, options)).toBeNull();
  });

  it("offers a remote branch only when there is no local one", () => {
    expect(existingBranches(options)).toEqual(["main", "topic", "origin/review"]);
  });
});

describe("removalText", () => {
  it("lists what deleting the folder would lose", () => {
    const text = removalText(
      {
        ...removal,
        changed: ["src/cart.ts"],
        untracked: ["notes.txt"],
        commits: { count: 3, subjects: ["Round the total once", "Add a test"] },
        runningChats: 1,
      },
      "shop",
    );
    expect(text.title).toBe("Remove the worktree “fix/total”?");
    expect(text.lead).toBe("The folder is deleted. This cannot be undone for:");
    expect(text.risks).toEqual([
      { title: "2 files are not committed", lines: ["src/cart.ts", "notes.txt (new)"] },
      {
        title: "3 commits are not pushed (they stay on the branch)",
        lines: ["Round the total once", "Add a test", "and 1 more"],
      },
      { title: "1 agent is still running here and will be stopped", lines: [] },
    ]);
    expect(text.footer).toBe("Restore cannot recover uncommitted changes or new files. The branch fix/total and its commits stay in shop. 2 chats are archived.");
    expect(text.action).toBe("Delete folder");
  });

  it("does not claim a loss when only commits or running work are there", () => {
    const text = removalText(
      { ...removal, commits: { count: 1, subjects: ["Add cents"] }, runningTerminals: 2, chats: 0 },
      "shop",
    );
    expect(text.lead).toBe("The folder is deleted.");
    expect(text.risks.map((risk) => risk.title)).toEqual([
      "1 commit is not pushed (it stays on the branch)",
      "2 terminals are running here and will be closed",
    ]);
    expect(text.footer).toBe("The branch fix/total and its commits stay in shop.");
  });

  it("says when commits would be left on no branch, and that they are not lost", () => {
    const text = removalText(
      { ...removal, branch: null, commits: { count: 1, subjects: ["Try"] }, chats: 1 },
      "shop",
    );
    expect(text.title).toBe("Remove this worktree?");
    expect(text.lead).toBe("The folder is deleted.");
    expect(text.risks[0]!.title).toBe(
      "1 commit is not pushed and is on no branch (Gomsoon keeps a ref to it)",
    );
    expect(text.footer).toBe("1 chat is archived.");
  });

  it("keeps the folder of a worktree Gomsoon did not make", () => {
    const text = removalText({ ...removal, removesFolder: false, runningChats: 2 }, "shop");
    expect(text.title).toBe("Remove “fix/total” from the list?");
    expect(text.lead).toBe("The folder stays on disk.");
    expect(text.footer).toBe("2 chats are hidden until the folder is opened again.");
    expect(text.action).toBe("Remove from list");
  });

  it("says why a folder Gomsoon made is staying", () => {
    const text = removalText(
      { ...removal, removesFolder: false, keptReason: "The worktree is locked", chats: 0 },
      "shop",
    );
    expect(text.lead).toBe("The folder stays on disk. The worktree is locked");
    expect(text.footer).toBe("");
  });
});
