import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ArchiveDialog } from "./ArchiveActions";

vi.mock("../api", () => ({}));

const props = { busy: false, close() {}, confirm() {} };

it("warns that undo cannot restart a task", () => {
  const html = renderToStaticMarkup(<ArchiveDialog {...props}
    action={{ kind: "chat", id: "1", name: "Fix bug" }} />);
  expect(html).toContain("Stop and archive");
  expect(html).toContain("Fix bug");
  expect(html).toContain("won’t restart");
  expect(html).toContain("Cancel");
});

it("shows the project impact before removing it", () => {
  const html = renderToStaticMarkup(<ArchiveDialog {...props}
    action={{ kind: "project", name: "shop", ids: ["main", "topic"],
      preview: { chats: 8, running: 1, remove: 2, keep: 1, token: "secret-preview" } }} />);
  expect(html).toContain("Stop 1 running task and archive 8 chats");
  expect(html).toContain("2 worktrees will be removed. 1 will stay.");
  expect(html).toContain("branches will stay on disk");
  expect(html).not.toContain("secret-preview");
});

it("warns about stopping running tasks across a parent and its subagents", () => {
  const dialog = (chats: number, running: number) => renderToStaticMarkup(<ArchiveDialog {...props}
    action={{ kind: "tree", id: "1", name: "Fix bug", preview: { chats, running, token: "secret" } }} />);
  expect(dialog(2, 1)).toContain("Stop and archive?");
  expect(dialog(2, 1)).toContain("1 running task");
  expect(dialog(2, 1)).toContain("its subagent");
  expect(dialog(2, 1)).toContain("won’t restart the task");
  expect(dialog(2, 1)).toContain("aria-describedby");
  expect(dialog(7, 2)).toContain("2 running tasks");
  expect(dialog(7, 2)).toContain("6 subagents");
  expect(dialog(7, 2)).toContain("won’t restart the tasks");
  expect(dialog(7, 2)).toContain(">Stop and archive<");
  expect(dialog(7, 2)).not.toContain("secret");
});
