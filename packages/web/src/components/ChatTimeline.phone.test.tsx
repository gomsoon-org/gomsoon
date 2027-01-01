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

function render(
  draft: string,
  overrides: Partial<ChatSessionState> = {},
  phone = true,
  onSendTurn: () => Promise<void> = async () => undefined,
) {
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
      onSendTurn={onSendTurn} onFollowUp={async () => true} onChangeSettings={async () => undefined}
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

it.each([true, false])("shows a pending bubble and button spinner while sending, hides duplicates, and restores on failure (phone=%s)", async phone => {
  let rejectSend!: (error: Error) => void;
  const onSendTurn = () => new Promise<void>((_, reject) => { rejectSend = reject; });
  render("Ship it", { status: "idle" }, phone, onSendTurn);

  const sendBtn = host.querySelector<HTMLButtonElement>(phone ? ".phone-disc.send" : ".ws-composer-actions .ws-btn.primary")!;
  await act(async () => { sendBtn.click(); });

  const pending = host.querySelector(".ws-pending-send");
  expect(pending?.textContent).toContain("Ship it");
  expect(pending?.textContent).toContain("Sending…");
  expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  expect(host.querySelector(".ws-composer-actions .ws-btn-spinner")).not.toBeNull();
  expect(actions()).not.toContain("Stop");
  expect(actions()).not.toContain("■ Stop");

  // If the server pushes the real user message before the HTTP response settles, do not duplicate it.
  render("Ship it", {
    status: "running",
    messages: [
      { id: "u1", role: "user", text: "Hello", timestamp: "2026-12-28T14:14:00.000Z", streaming: false, toolCalls: [] },
      { id: "u2", role: "user", text: "Ship it", timestamp: "2026-12-28T14:15:00.000Z", streaming: false, toolCalls: [] },
    ],
  }, phone, onSendTurn);
  expect(host.querySelector(".ws-pending-send")).toBeNull();

  // Failure clears the pending state and restores the draft in the composer.
  render("Ship it", { status: "idle" }, phone, onSendTurn);
  await act(async () => { rejectSend(new Error("network")); });
  expect(host.querySelector(".ws-pending-send")).toBeNull();
  expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Ship it");
});

it.each([true, false])("shows queueing feedback on the clicked follow-up button while busy (phone=%s)", async phone => {
  let resolveSend!: () => void;
  const onSendTurn = () => new Promise<void>((resolve) => { resolveSend = resolve; });
  render("Next step", { status: "running" }, phone, onSendTurn);

  const queueBtn = [...host.querySelectorAll<HTMLButtonElement>(".ws-composer-actions button")]
    .find((btn) => btn.textContent?.includes("Queue"))!;
  await act(async () => { queueBtn.click(); });

  const pending = host.querySelector(".ws-pending-send");
  expect(pending?.textContent).toContain("Next step");
  expect(pending?.textContent).toContain("Queueing…");
  expect(host.querySelector(".ws-composer-actions button.sending .ws-btn-spinner")).not.toBeNull();
  expect(host.querySelector(".ws-composer-actions button.sending")?.textContent).toContain("Queueing…");

  await act(async () => { resolveSend(); });
  expect(host.querySelector(".ws-pending-send")).toBeNull();
});
