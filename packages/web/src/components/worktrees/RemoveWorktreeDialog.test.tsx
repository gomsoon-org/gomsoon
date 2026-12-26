import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RemoveWorktreeDialog, type PendingRemoval } from "./RemoveWorktreeDialog";

const pending: PendingRemoval = {
  workspaceId: "ws-1",
  repository: "shop",
  changed: false,
  removal: {
    removesFolder: true,
    needsConfirmation: true,
    confirmation: "a.b",
    branch: "topic",
    changed: ["cart.ts"],
    untracked: [],
    commits: { count: 0, subjects: [] },
    operation: null,
    submodules: [],
    repositories: [],
    runningChats: 0,
    runningTerminals: 0,
    chats: 0,
  },
};

const disabled = (busy: boolean) =>
  renderToStaticMarkup(
    <RemoveWorktreeDialog
      pending={pending}
      busy={busy}
      error={null}
      onCancel={() => undefined}
      onConfirm={() => undefined}
    />,
  ).match(/<button[^>]*disabled=""/g)?.length ?? 0;

describe("remove worktree dialog", () => {
  it("cannot be closed while the folder is being removed", () => {
    expect(disabled(false)).toBe(0);
    // Close, Cancel and the delete button.
    expect(disabled(true)).toBe(3);
  });
});

it("requires a choice and makes hidden characters visible before cleanup", () => {
  const show = (error?: string) => renderToStaticMarkup(
    <RemoveWorktreeDialog
      pending={{ ...pending, removal: { ...pending.removal, teardown: {
        commands: ["echo test\u202E"], error,
      } } }}
      busy={false} error={null} onCancel={() => {}} onConfirm={() => {}}
    />,
  );
  expect(show()).toContain("[U+202E]");
  expect(show().match(/type="radio"/g)).toHaveLength(2);
  expect(show()).toMatch(/disabled="">Continue/);
  expect(show("Cleanup failed")).toContain("Delete without retrying");
  expect(show("Cleanup failed")).toContain("If you delete the folder");
  expect(show("Cleanup failed")).not.toContain("The folder is deleted.");
  expect(show("Cleanup failed")).not.toContain("Run cleanup");
});
