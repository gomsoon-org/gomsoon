// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useArchiveActions } from "./ArchiveActions";

const api = vi.hoisted(() => ({
  archiveChat: vi.fn(),
  archiveTree: vi.fn(),
  previewArchiveTree: vi.fn(),
  previewRemoval: vi.fn(),
  removeProject: vi.fn(),
  restoreArchivedChat: vi.fn(),
  undoArchiveTree: vi.fn(),
}));
vi.mock("../api", () => api);

let root: Root;
let node: HTMLElement;
let actions: ReturnType<typeof useArchiveActions>;
const reload = vi.fn(async () => {});

function Harness() {
  actions = useArchiveActions({
    reload, title: id => `Chat ${id}`, family: id => id === "a" ? ["a", "b", "c"] : [id],
  });
  return <>{actions.notice}{actions.dialogs}</>;
}

function later<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const leaving = () => [...actions.leaving].sort();
const button = (text: string) =>
  [...node.querySelectorAll("button")].find(b => b.textContent!.startsWith(text))!;
const start = (id: string, instant = true) =>
  act(async () => { void actions.startArchive(id, () => actions.archive(id, false, instant), instant); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  api.previewArchiveTree.mockResolvedValue({ tree: null });
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("takes a chat off the list before the Mac answers", async () => {
  api.previewArchiveTree.mockReturnValue(new Promise(() => {}));
  await start("a");
  expect(leaving()).toEqual(["a"]);
});

it("archives several chats without waiting for the first", async () => {
  const first = later();
  api.archiveChat.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
  await start("a");
  await start("b");
  expect(api.archiveChat.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  expect(leaving()).toEqual(["a"]);
  await act(async () => first.resolve());
  expect(leaving()).toEqual([]);
  expect(node.textContent).toContain("Chat archived");
});

it("keeps the chat off the list until the new list is in", async () => {
  const list = later();
  reload.mockReturnValueOnce(list.promise);
  api.archiveChat.mockResolvedValue({ ok: true });
  await start("a");
  expect(leaving()).toEqual(["a"]);
  await act(async () => list.resolve());
  expect(leaving()).toEqual([]);
});

it("brings the chat back and says why when it could not be archived", async () => {
  api.archiveChat.mockRejectedValue(new Error("Disk is full"));
  await start("a");
  expect(leaving()).toEqual([]);
  expect(node.textContent).toContain("Disk is full");
});

it("keeps the reason on screen when another archive goes on", async () => {
  const preview = later<{ tree: null }>();
  api.previewArchiveTree.mockResolvedValueOnce({ tree: null }).mockReturnValueOnce(preview.promise);
  const first = later();
  api.archiveChat.mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
  await start("a");
  await start("b");
  await act(async () => first.reject(new Error("Disk is full")));
  await act(async () => preview.resolve({ tree: null }));
  expect(api.archiveChat).toHaveBeenLastCalledWith("b", false);
  expect(node.textContent).toContain("Disk is full");
});

it("brings a running chat back while it asks to stop it", async () => {
  api.archiveChat.mockRejectedValueOnce(conflict("This task is running")).mockReturnValue(new Promise(() => {}));
  await start("a");
  expect(leaving()).toEqual([]);
  expect(node.textContent).toContain("Stop and archive?");
  await act(async () => button("Stop and archive").click());
  expect(api.archiveChat).toHaveBeenLastCalledWith("a", true);
  expect(leaving()).toEqual(["a"]);
  expect(node.querySelector("dialog")).toBeNull();
});

it("leaves a task that is known to run on the list while it asks", async () => {
  const answer = later();
  api.archiveChat.mockReturnValue(answer.promise);
  await start("a", false);
  expect(api.archiveChat).toHaveBeenCalledWith("a", false);
  expect(leaving()).toEqual([]);
  await act(async () => answer.reject(conflict("This task is running")));
  expect(node.textContent).toContain("Stop and archive?");
});

it("does not replace a question that is being answered", async () => {
  const second = later();
  api.archiveChat.mockRejectedValueOnce(conflict("This task is running")).mockReturnValueOnce(second.promise);
  await start("a");
  await start("b");
  await act(async () => second.reject(conflict("This task is running")));
  expect(node.querySelector("dialog")!.textContent).toContain("Chat a");
  expect(leaving()).toEqual([]);
  expect(node.textContent).toContain("“Chat b” is still running");
});

it("keeps a parent listed until its children are confirmed, then hides them all", async () => {
  api.previewArchiveTree.mockResolvedValue({ tree: { chats: 3, running: 1, token: "t" } });
  const done = later<{ undo: string }>();
  api.archiveTree.mockReturnValue(done.promise);
  await start("a", false);
  expect(leaving()).toEqual([]);
  await act(async () => button("Stop and archive all").click());
  expect(leaving()).toEqual(["a", "b", "c"]);
  expect(node.querySelector("dialog")).toBeNull();
  await act(async () => done.resolve({ undo: "u" }));
  expect(leaving()).toEqual([]);
  expect(node.textContent).toContain("3 chats archived");
});

it("forgets what was leaving when the Mac changes", async () => {
  const old = later();
  api.archiveChat.mockReturnValue(old.promise);
  await start("a");
  act(() => actions.reset());
  expect(leaving()).toEqual([]);
  await act(async () => old.reject(new Error("Old Mac")));
  expect(node.textContent).not.toContain("Old Mac");
});
