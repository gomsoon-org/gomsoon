// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";
import { ChatTimeline } from "./ChatTimeline";

const CONTEXT_USAGE = {
  id: "ctx-1",
  used: 212_000,
  window: 400_000,
  choices: [1_000_000, 400_000],
  compact: true,
  categories: [{ name: "Messages", tokens: 120_000 }],
};

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeSession(overrides: Partial<ChatSessionState> = {}): ChatSessionState {
  return ChatSessionStateSchema.parse({
    sessionId: "s1",
    workspaceId: "w1",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    status: "running",
    contextUsage: CONTEXT_USAGE,
    updatedAt: "2026-12-28T14:15:00.000Z",
    messages: [
      { id: "u1", role: "user", text: "Hello", timestamp: "2026-12-28T14:14:00.000Z" },
      { id: "a1", role: "assistant", text: "Working...", timestamp: "2026-12-28T14:14:01.000Z", streaming: true },
    ],
    ...overrides,
  });
}

describe("ChatTimeline composer reconciliation", () => {
  let host: HTMLDivElement;
  let root: Root;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    consoleError.mockRestore();
    vi.unstubAllGlobals();
  });

  function renderTimeline(
    overrides: Partial<ChatSessionState> = {},
    sendError: string | null = null,
  ) {
    const session = makeSession(overrides);
    act(() => {
      root.render(
        <ChatTimeline
          session={session}
          worktreeBase="origin/main"
          mainFolderAvailable
          catalogs={[]}
          draft=""
          onDraftChange={() => undefined}
          loading={false}
          sendError={sendError}
          onSendTurn={async () => undefined}
          onFollowUp={async () => true}
          onChangeSettings={async () => undefined}
          onCancelTurn={async () => undefined}
          onRespondPermission={async () => undefined}
          onRetryAccount={async () => null}
          onRewind={async () => undefined}
          onLoadOlder={async () => undefined}
        />,
      );
    });
  }

  it("keeps a single FollowUpQueue and removes it cleanly across sendError and queue updates", () => {
    renderTimeline({ queue: [{ id: "q1", prompt: "First queued" }] });
    expect(host.querySelectorAll(".ws-queue")).toHaveLength(1);

    // Toggling a sibling before FollowUpQueue (sendError) while ContextMeter is also mounted
    // must not orphan the previous FollowUpQueue DOM node.
    renderTimeline({ queue: [{ id: "q2", prompt: "Second queued" }] }, "queue_changed");
    expect(host.querySelectorAll(".ws-queue")).toHaveLength(1);
    expect(host.querySelector(".ws-queue")?.textContent).toContain("Second queued");

    const errorBanner = host.querySelector(".ws-composer-wrap .gm-banner.error");
    const queueSection = host.querySelector(".ws-queue");
    expect(errorBanner).not.toBeNull();
    expect(queueSection).not.toBeNull();
    expect(errorBanner!.compareDocumentPosition(queueSection!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    renderTimeline({ status: "idle", queuePaused: true, queue: [{ id: "q3", prompt: "Third queued" }] }, null);
    expect(host.querySelectorAll(".ws-queue")).toHaveLength(1);
    expect(host.querySelector(".ws-queue")?.textContent).toContain("Third queued");
    expect(host.querySelector(".ws-queue")?.textContent).toContain("Paused");

    renderTimeline({ status: "running", queuePaused: false, queue: [] }, "queue_changed");
    expect(host.querySelectorAll(".ws-queue")).toHaveLength(0);

    const duplicateKeyErrors = consoleError.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && arg.includes("same key")),
    );
    expect(duplicateKeyErrors).toHaveLength(0);
  });

  it("resets FollowUpQueue editing state when switching sessions", () => {
    renderTimeline({ sessionId: "s1", queue: [{ id: "q1", prompt: "Draft edit" }] });
    const editBtn = [...host.querySelectorAll(".ws-queue button")].find(
      (btn) => btn.textContent === "Edit",
    ) as HTMLButtonElement | undefined;
    expect(editBtn).toBeDefined();
    act(() => editBtn!.click());
    expect(host.querySelector(".ws-queue-edit")).not.toBeNull();

    renderTimeline({ sessionId: "s2", queue: [{ id: "q1", prompt: "Other chat queue" }] });
    expect(host.querySelectorAll(".ws-queue")).toHaveLength(1);
    expect(host.querySelector(".ws-queue-edit")).toBeNull();
    expect(host.querySelector(".ws-queue")?.textContent).toContain("Other chat queue");
  });
});
