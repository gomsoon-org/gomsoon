import { describe, expect, it } from "vitest";
import { activeToken, chooseItem, editDraft, draftText, renderPrompt } from "./prompt-choices";
import { suggestionCacheKey } from "./PromptInput";
import { draftWithPrompt } from "./InterruptedNotice";
import { localFolderPicker, recentFolders, folderPath } from "./folder-choices";

describe("prompt suggestions", () => {
  it("does not treat a URL, email, hash or absolute subpath as a mention", () => {
    for (const s of ["a@b", "#tag", "https://a/path", "/tmp/file", "$skill"]) expect(activeToken(s, s.length)).toBeNull();
    expect(activeToken("a\n/gr", 5)).toEqual({ start: 2, end: 5, kind: "slash", query: "gr" });
  });
  it("keeps editable arguments beside each selected skill and preserves the body", () => {
    const first = chooseItem("/gr\n/re\n\nCheck /tmp and /research", 3, { kind: "skill", name: "grill-me" });
    expect(draftText(first.draft)).toBe("/grill-me \n/re\n\nCheck /tmp and /research");
    expect(first.caret).toBe(10);
    const second = chooseItem(first.draft, 14, { kind: "skill", name: "research" });
    const text = '/grill-me one\n/research "two words"\n\nCheck /tmp and /research';
    const args = editDraft(second.draft, text.replace("one", ""), 32);
    const draft = editDraft(args, text, 13);
    expect(renderPrompt(draft, "claude")).toBe(text);
    expect(renderPrompt(draft, "codex")).toBe(text.replace("/grill", "$grill").replace("/research", "$research"));
    expect(renderPrompt(editDraft(draft, text.slice(14), 0), "codex")).toBe('$research "two words"\n\nCheck /tmp and /research');
  });
  it("preserves the selected skill when a rewind appends a previous prompt", () => {
    const { draft } = chooseItem("/ha high ", 3, { kind: "skill", name: "handoff" });
    const text = draftWithPrompt(draftText(draft), "Check /handoff");
    const restored = editDraft(draft, text, text.length);
    expect(renderPrompt(restored, "codex")).toBe("$handoff high\n\nCheck /handoff");
    expect(renderPrompt(restored, "claude")).toBe("/handoff high\n\nCheck /handoff");
  });
  it("inserts at the caret and stops converting a skill changed into a path", () => {
    const pick = chooseItem("hi /gr now", 6, { kind: "skill", name: "grill-me" });
    expect(renderPrompt(pick.draft, "codex")).toBe("hi $grill-me now");
    expect(pick.caret).toBe(13);
    const path = "hi /grill-me/file now";
    expect(renderPrompt(editDraft(pick.draft, path, 17), "codex")).toBe(path);
    expect(renderPrompt("/tmp\nplain text", "codex")).toBe("/tmp\nplain text");
    expect(chooseItem("open @de now", 8, { kind: "file", name: "a b.md" }).draft).toBe('open @"a b.md" now');
    const command = chooseItem("/te", 3, { kind: "command", name: "test" });
    expect(renderPrompt(command.draft, "codex")).toBe("/test ");
  });
  it("scopes suggestion cache keys by target so switching sessions or workspaces does not reuse stale results", () => {
    expect(suggestionCacheKey("s1", "claude", "slash", "")).not.toBe(
      suggestionCacheKey("s2", "claude", "slash", ""),
    );
    expect(suggestionCacheKey({ workspaceId: "ws1" }, "claude", "file", "a")).not.toBe(
      suggestionCacheKey({ workspaceId: "ws2" }, "claude", "file", "a"),
    );
    expect(suggestionCacheKey({ workspaceId: null }, "claude", "slash", "")).not.toBe(
      suggestionCacheKey({ workspaceId: "ws1" }, "claude", "slash", ""),
    );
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

it("only uses the desktop picker when browsing the local computer", () => {
  const pickFolder = async () => "/project";
  expect(localFolderPicker(null, { pickFolder })).toBe(pickFolder);
  expect(localFolderPicker("remote", { pickFolder })).toBeUndefined();
  expect(localFolderPicker(null, {})).toBeUndefined();
});
