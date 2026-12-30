// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";
import { ChatTimeline } from "./ChatTimeline";

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let host: HTMLDivElement;
let root: Root;
const onHiddenNames = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  onHiddenNames.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(draft: string, overrides: Partial<ChatSessionState> = {}, phone = true) {
  const session = ChatSessionStateSchema.parse({
    sessionId: "s1", workspaceId: "w1", provider: "claude", title: "Chat", cwd: "/repo", status: "running",
    contextUsage: {
      id: "ctx-1", used: 100_000, window: 400_000, choices: [], compact: true,
      categories: [{ name: "Messages", tokens: 90_000 }],
    },
    updatedAt: "2026-12-28T14:15:00.000Z",
    messages: [{ id: "u1", role: "user", text: "Hello", timestamp: "2026-12-28T14:14:00.000Z" }],
    ...overrides,
  });
  act(() => root.render(
    <ChatTimeline session={session} phone={phone} onHiddenNames={onHiddenNames} worktreeBase="origin/main"
      mainFolderAvailable catalogs={[]} draft={draft} onDraftChange={() => undefined} loading={false} sendError={null}
      onSendTurn={async () => undefined} onFollowUp={async () => true} onChangeSettings={async () => undefined}
      onCancelTurn={async () => undefined} onRespondPermission={async () => undefined}
      onRetryAccount={async () => null} onRewind={async () => undefined} onLoadOlder={async () => undefined} />,
  ));
}
const actions = () => [...host.querySelectorAll(".ws-composer-actions button")]
  .map(b => b.getAttribute("aria-label") ?? b.textContent!.trim());

it("offers Queue and Steer on a phone only once there is a message", () => {
  render("");
  expect(actions()).toEqual(["Stop"]);
  expect(onHiddenNames).toHaveBeenLastCalledWith(null);

  render("Also check the tests");
  expect(actions()).toHaveLength(3);
  expect(actions()).toEqual(expect.arrayContaining(["Stop", "Queue", "Steer"]));
  expect(host.querySelector(".ws-composer-wrap.composing")).not.toBeNull();
  expect(onHiddenNames).toHaveBeenLastCalledWith(expect.stringMatching(/\S/));

  render("");
  expect(actions()).toEqual(["Stop"]);
  expect(onHiddenNames).toHaveBeenLastCalledWith(null);
});

it("shows one Send button on a phone when nothing runs", () => {
  render("", { status: "idle" });
  expect(actions()).toEqual(["Send"]);
  expect(host.querySelector<HTMLButtonElement>(".phone-disc.send")!.disabled).toBe(true);
  render("Hi", { status: "idle" });
  expect(host.querySelector<HTMLButtonElement>(".phone-disc.send")!.disabled).toBe(false);
  expect(onHiddenNames).toHaveBeenLastCalledWith(null);
});

it("opens the context details from the ring", () => {
  render("");
  expect(host.querySelector(".context-summary")).toBeNull();
  const ring = host.querySelector<HTMLButtonElement>(".context-ring")!;
  expect(ring.getAttribute("aria-label")).toBe("Context 25% used");
  act(() => ring.click());
  const panel = document.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(panel.textContent).toContain("100K / 400K");
  expect(panel.textContent).toContain("Compact now");
});

it("keeps the context bar and labelled buttons on a wide screen", () => {
  render("", {}, false);
  expect(host.querySelector(".context-summary")).not.toBeNull();
  expect(host.querySelector(".context-ring")).toBeNull();
  expect(actions()).toHaveLength(3);
  expect(actions()).toContain("■ Stop");
});

it("names a limited permission together with the model, but not one the warning icon shows", () => {
  render("Hi", { mode: "ask" });
  expect(onHiddenNames).toHaveBeenLastCalledWith(expect.stringMatching(/ · Manual$/));
  render("Hi", { mode: "auto" });
  expect(onHiddenNames).toHaveBeenLastCalledWith(expect.not.stringContaining("·"));
});

it("says why there is no context number", () => {
  render("", { contextUsage: undefined });
  const ring = host.querySelector<HTMLButtonElement>(".context-ring")!;
  expect(ring.getAttribute("aria-label")).toBe("Waiting for context usage");
  expect(ring.disabled).toBe(true);
});

it("keeps Stop resume out of the row of controls", () => {
  render("", { status: "idle", restartRecovery: "queued" });
  expect(actions()).toEqual(["Send"]);
  expect(host.querySelector(".ws-composer-wrap > .gm-ghost-btn")!.textContent).toBe("Stop resume");
});

it.each([true, false])("opens the failed Codex turn's rewind confirmation (phone=%s)", phone => {
  render("", {
    provider: "codex", status: "error",
    messages: [{
      id: "u", role: "user", text: "Original request", timestamp: "2026-12-28T14:14:00.000Z",
      rewind: "conversation", streaming: false, toolCalls: [],
    }],
  }, phone);
  const rewind = host.querySelector<HTMLButtonElement>('[aria-label="Rewind to here"]');
  expect(rewind).not.toBeNull();
  act(() => rewind!.click());
  expect(host.querySelector("dialog[open]")?.textContent).toContain("Original request");
});
