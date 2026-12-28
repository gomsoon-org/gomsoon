// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceRemoval } from "@gomsoon/protocol";
import { archiveWorkspace, fetchWorkspaceRemoval } from "../../api";
import { useWorktreeDialogs } from "./useWorktreeDialogs";

vi.mock("../../api", () => ({ archiveWorkspace: vi.fn(), fetchWorkspaceRemoval: vi.fn() }));

const preview: WorkspaceRemoval = {
  removesFolder: true, needsConfirmation: true, confirmation: "a.b", branch: "topic",
  changed: [], untracked: [], commits: { count: 0, subjects: [] }, operation: null,
  submodules: ["speech-engine"], repositories: [], runningChats: 0, runningTerminals: 0, chats: 1,
};

let dialogs: ReturnType<typeof useWorktreeDialogs>;
const reload = vi.fn(async () => {});
function TestApp() {
  dialogs = useWorktreeDialogs({
    workspaces: [], providerPicker: null, openChat: async () => {}, reload, notify: vi.fn(),
  });
  return dialogs.dialogs;
}

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  root = createRoot(container);
  await act(async () => root.render(<TestApp />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("closes after confirmation even when archive was clicked twice before the preview arrived", async () => {
  const first = deferred<WorkspaceRemoval>();
  const late = deferred<WorkspaceRemoval>();
  const deletion = deferred<void>();
  vi.mocked(fetchWorkspaceRemoval).mockReturnValueOnce(first.promise).mockReturnValueOnce(late.promise);
  vi.mocked(archiveWorkspace).mockReturnValueOnce(deletion.promise);
  await act(async () => {
    void dialogs.archive("ws");
    void dialogs.archive("ws");
    first.resolve(preview);
  });
  await act(async () => container.querySelector<HTMLButtonElement>(".danger")!.click());
  expect(container.textContent).toContain("Working…");
  await act(async () => late.resolve({ ...preview }));
  await act(async () => deletion.resolve());
  expect(container.querySelector("dialog[open]")).toBeNull();
  expect(archiveWorkspace).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("allows a fresh attempt after preview failure and leaves a rejected deletion visible", async () => {
  vi.mocked(fetchWorkspaceRemoval).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(preview);
  vi.mocked(archiveWorkspace).mockRejectedValueOnce(new Error("busy"));
  await act(async () => dialogs.archive("ws"));
  expect(archiveWorkspace).not.toHaveBeenCalled();
  await act(async () => dialogs.archive("ws"));
  await act(async () => container.querySelector<HTMLButtonElement>(".danger")!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("busy");
  expect(archiveWorkspace).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();
});
