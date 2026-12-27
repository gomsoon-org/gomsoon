import { describe, expect, it } from "vitest";
import { activeToken, chooseItem, splitDraft, renderPrompt } from "./prompt-choices";
import { recentFolders, folderPath } from "./folder-choices";

describe("prompt suggestions", () => {
  it("does not treat a URL, email, hash or absolute subpath as a mention", () => {
    for (const s of ["a@b", "#tag", "https://a/path", "/tmp/file", "$skill"]) expect(activeToken(s, s.length)).toBeNull();
    expect(activeToken("a\n/gr", 5)).toEqual({ start: 2, end: 5, kind: "slash", query: "gr" });
  });
  it("keeps two chips and inserts quoted file paths at the caret", () => {
    const first = chooseItem("hi /gr", 6, { kind: "skill", name: "grill-me" });
    expect(renderPrompt(first.draft, "codex")).toBe("$grill-me\nhi ");
    const draft = splitDraft(first.draft);
    const second = chooseItem({ ...draft, text: draft.text + "/re" }, 6, { kind: "skill", name: "research" });
    expect(renderPrompt(second.draft, "claude")).toBe("/grill-me\n/research\nhi ");
    expect(renderPrompt(second.draft, "codex")).toBe("$grill-me\n$research\nhi ");
    expect(splitDraft("/tmp\nplain text").tags).toEqual([]);
    expect(chooseItem("open @de now", 8, { kind: "file", name: "a b.md" }).draft).toBe('open @"a b.md" now');
    const command = chooseItem("/te", 3, { kind: "command", name: "test" });
    expect(renderPrompt(command.draft, "codex")).toBe("/test\n");
  });
});

it("orders recent folders by chat activity and excludes linked and archived workspaces", () => {
  const first = { id: "a", name: "One", cwd: "/work/a", updatedAt: "1" };
  const second = { id: "b", name: "Two", cwd: "/work/b", updatedAt: "2" };
  const git = { repository: "repo", repositoryId: "repo", branch: "test", linked: true, root: true };
  const folders = [first, second, { ...first, id: "other", git }, { ...second, id: "old", archivedAt: "3" }];
  expect(recentFolders(folders, [{ projectId: "a", updatedAt: "3" }], "work")).toEqual([first, second]);
  expect(recentFolders(folders, [], "ONE")).toEqual([first]);
  expect(recentFolders(folders, [], "")).toEqual([second, first]);
  expect(folderPath("query")).toBe(false);
  expect(folderPath("/work/a")).toBe(true);
});

it("credits a linked chat to its original folder without offering that worktree as a recent project", () => {
  const git = { repository: "demo", repositoryId: "demo/.git", branch: "main", linked: false, root: true };
  const home = { id: "home", name: "Demo", cwd: "/demo", updatedAt: "1", git };
  const linked = { ...home, id: "linked", cwd: "/tree", git: { ...git, linked: true } };
  const other = { id: "other", name: "Other", cwd: "/other", updatedAt: "2" };
  const activity = [{ projectId: linked.id, updatedAt: "3" }];
  expect(recentFolders([other, linked, home], activity, "")).toEqual([home, other]);
});
