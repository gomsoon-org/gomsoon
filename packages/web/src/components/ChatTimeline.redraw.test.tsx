// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";
import { ChatTimeline } from "./ChatTimeline";

const drawn = vi.hoisted(() => [] as string[]);
vi.mock("./MarkdownContent", async (original) => ({
  ...(await original<typeof import("./MarkdownContent")>()),
  MarkdownContent: ({ text }: { text: string }) => { drawn.push(text); return <p>{text}</p>; },
}));

const time = "2026-12-23T10:00:00.000Z";
const chat = ChatSessionStateSchema.parse({
  sessionId: "s1", workspaceId: "w1", provider: "claude", title: "Chat", cwd: "/repo", updatedAt: time,
  status: "running",
  messages: [
    { id: "u1", role: "user", text: "First question", timestamp: time, rewind: "conversation" },
    { id: "a1", role: "assistant", text: "First answer", timestamp: time },
    { id: "u2", role: "user", text: "Second question", timestamp: time },
    { id: "a2", role: "assistant", text: "Sec", timestamp: time, streaming: true },
  ],
});

let root: Root;
let node: HTMLElement;
const draw = (session: ChatSessionState, draft = "") => act(async () => root.render(
  <ChatTimeline session={session} catalogs={[]} draft={draft} onDraftChange={() => undefined} loading={false}
    sendError={null} onSendTurn={async () => undefined} onFollowUp={async () => true}
    onChangeSettings={async () => undefined} onCancelTurn={async () => undefined}
    onRespondPermission={async () => undefined} onRetryAccount={async () => null}
    onRewind={async () => undefined} onLoadOlder={async () => undefined} />,
));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo ??= () => undefined;
  node = document.body.appendChild(document.createElement("div"));
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

it("draws only the message that grew while a reply streams", async () => {
  await draw(chat);
  expect(node.textContent).toContain("First answer");
  drawn.length = 0;
  await draw({
    ...chat, revision: chat.revision + 1,
    messages: chat.messages.map((m) => m.id === "a2" ? { ...m, text: "Second answer" } : m),
  });
  expect(node.textContent).toContain("Second answer");
  expect(drawn).toEqual(["Second answer"]);
});

it("draws no message again while the next one is typed", async () => {
  const idle: ChatSessionState = {
    ...chat, status: "idle", messages: chat.messages.map((m) => ({ ...m, streaming: false })),
  };
  await draw(idle);
  expect(node.querySelector('[aria-label="Rewind to here"]')).not.toBeNull();
  drawn.length = 0;
  await draw(idle, "n");
  await draw(idle, "ne");
  expect(node.querySelector("textarea")!.value).toBe("ne");
  expect(drawn).toEqual([]);
});

it("adds the date to the times once the day is over", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 11, 23, 23, 50));
    const at = new Date(2026, 11, 23, 22, 0).toISOString();
    const evening = { ...chat, messages: chat.messages.map((m) => ({ ...m, timestamp: at })) };
    await draw(evening);
    expect(node.textContent).not.toMatch(/23/);
    vi.setSystemTime(new Date(2026, 11, 24, 0, 10));
    await draw(evening, "n");
    expect(node.textContent).toMatch(/23/);
  } finally {
    vi.useRealTimers();
  }
});
