// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState, type ForkPreview } from "@gomsoon/protocol";
import { backStack } from "../lib/back-stack";
import { ChatTimeline, type ChatTimelineProps } from "./ChatTimeline";
import type { OnForked } from "./ForkConfirm";

const at = "2026-12-31T10:00:00.000Z";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const message = (id: string, role: "user" | "assistant", extra: object = {}) =>
  ({ id, role, text: `Text of ${id}`, timestamp: at, ...extra });
const chat = (overrides: object = {}) => ChatSessionStateSchema.parse({
  sessionId: "s1", workspaceId: "w1", provider: "claude", title: "Login flow", cwd: "/repo", updatedAt: at,
  messages: [message("u1", "user"), message("a1", "assistant"), message("u2", "user")],
  ...overrides,
});
const forked = chat({
  sessionId: "s2", workspaceId: "w2", title: "Login flow · Fork",
  forkedFrom: { sessionId: "s1", messageId: "a1", title: "Login flow", requestId: "00000000-0000-4000-8000-000000000001" },
});
const git: ForkPreview = { kind: "git", commit: "8d3e42a".padEnd(40, "0"), fallback: true };

let host: HTMLDivElement;
let root: Root;
let calls: { path: string; body: any }[];
let answer: (path: string) => unknown;
/** Whether the user was still in the chat when its fork arrived. */
let wasHere: boolean | undefined;
const onForked = vi.fn<OnForked>(async (_session, stillHere) => { wasHere = stillHere(); });
const onOpenChat = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  calls = [];
  answer = (path) => path.endsWith("/fork-preview") ? git : { session: forked };
  wasHere = undefined;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (!path.includes("/fork")) return new Response("{}", { status: 404 });
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    const body = await answer(path);
    return body instanceof Error
      ? new Response(JSON.stringify({ message: body.message }), { status: 409 })
      : new Response(JSON.stringify(body));
  });
  onForked.mockClear();
  onOpenChat.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(session: ChatSessionState = chat(), props: Partial<ChatTimelineProps> = {}) {
  act(() => root.render(
    <ChatTimeline session={session} catalogs={[]} draft="" onDraftChange={() => undefined} loading={false}
      sendError={null} onSendTurn={async () => undefined} onFollowUp={async () => true}
      onChangeSettings={async () => undefined} onCancelTurn={async () => undefined}
      onRespondPermission={async () => undefined} onRetryAccount={async () => null}
      onLoadOlder={async () => undefined} onForked={onForked} onOpenChat={onOpenChat} {...props} />,
  ));
}
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r)); });
const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };
const button = (name: string) => [...host.querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)!;
const card = () => host.querySelector<HTMLElement>(".ws-fork-card");
const article = (id: string) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const follows = (later: Node, earlier: Node) =>
  Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);
/** The menus in the order of the messages. */
const menus = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="More message actions"]')];
const openCard = async (index = 1) => {
  await click(menus()[index]!);
  await click(button("Fork from here"));
};

describe("the message menu", () => {
  it("offers Fork from here on completed user and assistant messages", async () => {
    render();
    expect(menus()).toHaveLength(3);
    expect(button("Fork from here")).toBeUndefined();
    await click(menus()[0]!);
    expect(host.querySelector('[role="menu"] [role="menuitem"]')!.textContent).toBe("Fork from here");
    expect(menus()[0]!.getAttribute("aria-expanded")).toBe("true");
  });

  it("is also on the phone", () => {
    render(chat(), { phone: true });
    expect(menus()).toHaveLength(3);
  });

  it("leaves out a streaming reply and what was sent during it", () => {
    render(chat({
      status: "running",
      messages: [message("u1", "user"), message("a1", "assistant", { streaming: true }), message("u2", "user")],
    }));
    expect(menus()).toHaveLength(1);
  });

  it("is absent in an archived chat and where forking is not offered", () => {
    render(chat({ archivedAt: at }));
    expect(menus()).toHaveLength(0);
    render(chat(), { onForked: undefined });
    expect(menus()).toHaveLength(0);
  });

  it("closes with Escape, an outside press and the Android back button", async () => {
    render();
    await click(menus()[0]!);
    act(() => { button("Fork from here").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(button("Fork from here")).toBeUndefined();
    expect(document.activeElement).toBe(menus()[0]);
    await click(menus()[0]!);
    act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(button("Fork from here")).toBeUndefined();
    await click(menus()[0]!);
    act(() => { backStack.back(); });
    expect(button("Fork from here")).toBeUndefined();
  });
});

describe("the fork confirmation", () => {
  it("opens below the selected message with what the fork would do", async () => {
    render();
    await openCard(1);
    expect(follows(card()!, article("a1"))).toBe(true);
    expect(follows(article("u2"), card()!)).toBe(true);
    expect(calls).toEqual([{ path: "/api/chat/sessions/s1/fork-preview", body: { messageId: "a1" } }]);
    expect(card()!.textContent).toContain("Fork from this message?");
    expect(card()!.textContent).toContain("Later messages stay in the original chat.");
    expect(card()!.textContent).toContain("New worktree");
    expect(card()!.textContent).toContain("8d3e42a · Current HEAD");
    expect(card()!.textContent).toContain("no earlier snapshot is available");
  });

  it("says that a saved commit is used when there is one", async () => {
    answer = () => ({ ...git, fallback: false });
    render();
    await openCard();
    expect(card()!.textContent).toContain("8d3e42a · Saved at this message");
    expect(card()!.textContent).not.toContain("no earlier snapshot");
  });

  it("warns about what a folder copy takes along", async () => {
    answer = () => ({ kind: "copy", fallback: true, bytes: 2 * 1024 * 1024, excluded: 3 });
    render();
    await openCard();
    expect(card()!.textContent).toContain("Copy current folder");
    expect(card()!.textContent).toContain("2.0 MB");
    expect(card()!.textContent).toContain("3 items not copied");
    expect(card()!.textContent).toContain("Check for sensitive files before continuing.");
  });

  it("can be cancelled without creating anything", async () => {
    render();
    await openCard();
    await click(button("Cancel"));
    expect(card()).toBeNull();
    expect(calls).toHaveLength(1);
    expect(onForked).not.toHaveBeenCalled();
  });

  it("creates the fork from exactly the shown preview", async () => {
    let finish!: (value: unknown) => void;
    answer = (path) => path.endsWith("/fork-preview") ? git : new Promise((resolve) => { finish = resolve; });
    render();
    await openCard();
    await click(button("Create fork"));
    expect(button("Creating fork…").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);
    expect(calls[1]).toEqual({
      path: "/api/chat/sessions/s1/fork",
      body: { messageId: "a1", requestId: expect.stringMatching(UUID), preview: git },
    });
    await act(async () => finish({ session: forked }));
    await settle();
    expect(onForked.mock.calls[0]![0].sessionId).toBe("s2");
    expect(wasHere).toBe(true);
    expect(card()).toBeNull();
  });

  it("makes a request ID on a plain HTTP page", async () => {
    const real = crypto;
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => real.getRandomValues(bytes) });
    render();
    await openCard();
    await click(button("Create fork"));
    expect(calls[1]!.body.requestId).toMatch(UUID);
  });

  it("reads the preview again after it failed", async () => {
    let failed = false;
    answer = () => failed ? git : (failed = true, new Error("Cannot verify this checkout."));
    render();
    await openCard();
    expect(card()!.querySelector('[role="alert"]')!.textContent).toBe("Cannot verify this checkout.");
    expect(button("Create fork")).toBeUndefined();
    await click(button("Try again"));
    expect(card()!.textContent).toContain("8d3e42a");
    expect(button("Create fork").disabled).toBe(false);
  });

  it("retries a failed creation with the same request ID", async () => {
    let attempts = 0;
    answer = (path) => path.endsWith("/fork-preview") ? git
      : ++attempts === 1 ? new Error("Offline") : { session: forked };
    render();
    await openCard();
    await click(button("Create fork"));
    expect(card()!.querySelector('[role="alert"]')!.textContent).toBe("Offline");
    await click(button("Try again"));
    const sent = calls.filter((call) => call.path.endsWith("/fork"));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(onForked).toHaveBeenCalledOnce();
  });

  it("asks again when the starting point changed before a retry", async () => {
    const next = { ...git, commit: "f".repeat(40) };
    let previews = 0, attempts = 0;
    answer = (path) => path.endsWith("/fork-preview") ? (++previews === 1 ? git : next)
      : ++attempts === 1 ? new Error("The starting point changed.") : { session: forked };
    render();
    await openCard();
    await click(button("Create fork"));
    await click(button("Try again"));
    expect(attempts).toBe(1);
    expect(card()!.textContent).toContain("fffffff");
    expect(card()!.textContent).toContain("The starting point changed. Check it and create the fork again.");
    await click(button("Create fork"));
    const sent = calls.filter((call) => call.path.endsWith("/fork"));
    expect(sent[1]!.body).toEqual({ ...sent[0]!.body, preview: next });
  });

  it("creates nothing when cancelled while a retry reads the preview", async () => {
    let finish!: (value: unknown) => void;
    let previews = 0;
    answer = (path) => !path.endsWith("/fork-preview") ? new Error("Offline")
      : ++previews === 1 ? git : new Promise((resolve) => { finish = resolve; });
    render();
    await openCard();
    await click(button("Create fork"));
    await click(button("Try again"));
    await click(button("Cancel"));
    await act(async () => finish(git));
    await settle();
    expect(calls.filter((call) => call.path.endsWith("/fork"))).toHaveLength(1);
  });

  it("reports that the user has left when the fork arrives later", async () => {
    let finish!: (value: unknown) => void;
    answer = (path) => path.endsWith("/fork-preview") ? git : new Promise((resolve) => { finish = resolve; });
    render();
    await openCard();
    await click(button("Create fork"));
    act(() => root.render(<p>Another chat</p>));
    await act(async () => finish({ session: forked }));
    await settle();
    expect(onForked).toHaveBeenCalledOnce();
    expect(wasHere).toBe(false);
  });
});

describe("a forked chat", () => {
  it("has a divider after the inherited messages that opens the original", async () => {
    render(forked);
    const rule = host.querySelector<HTMLElement>(".ws-fork-rule")!;
    expect(follows(rule, article("a1"))).toBe(true);
    expect(follows(article("u2"), rule)).toBe(true);
    expect(rule.textContent).toContain("Forked from Login flow");
    await click(rule.querySelector("button")!);
    expect(onOpenChat).toHaveBeenCalledWith("s1");
  });

  it("keeps the divider when the chat is read-only", () => {
    render(chat({ ...forked, archivedAt: at }), { onForked: undefined });
    expect(host.querySelector(".ws-fork-rule")).not.toBeNull();
  });

  it("has no divider while the fork point is not loaded", () => {
    render(chat({ ...forked, messages: [message("u9", "user")] }));
    expect(host.querySelector(".ws-fork-rule")).toBeNull();
  });
});
