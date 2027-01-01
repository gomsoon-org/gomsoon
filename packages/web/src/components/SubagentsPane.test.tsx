// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatSessionState } from "@gomsoon/protocol";
import { SubagentsPane } from "./SubagentsPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSubagent(id: string, overrides: Partial<ChatSessionState> = {}): ChatSessionState {
  return {
    sessionId: id,
    workspaceId: "ws-1",
    projectId: "ws-1",
    parentSessionId: "chat-parent",
    provider: "codex",
    nativeId: null,
    model: "gpt-6.3-astra",
    mode: "auto",
    revision: 1,
    activeTurnId: null,
    transcriptTruncated: false,
    title: id,
    cwd: "/Users/dev/project",
    status: "idle",
    sidebarOutcome: "done",
    createdAt: "2027-01-01T10:00:00.000Z",
    updatedAt: "2027-01-01T10:01:00.000Z",
    messages: [
      {
        id: `${id}-m1`,
        role: "assistant",
        text: `Findings from ${id}`,
        timestamp: "2027-01-01T10:01:00.000Z",
        toolCalls: [],
        streaming: false,
      },
    ],
    pendingPermissions: [],
    error: null,
    ...overrides,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function render(node: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

describe("SubagentsPane", () => {
  it("renders desktop side pane with tabs, transcript, and permission actions", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const onRespondPermission = vi.fn(async () => {});
    const spec = makeSubagent("chat-spec", {
      title: "#233 Spec Review",
      status: "waiting_permission",
      pendingPermissions: [
        {
          id: "perm-1",
          sessionId: "chat-spec",
          turnId: "turn-1",
          status: "pending",
          toolName: "commandExecution",
          summary: "Run git status",
          createdAt: "2027-01-01T10:01:00.000Z",
        },
      ],
    });
    const standards = makeSubagent("chat-std", { title: "#233 Standards Review" });

    const el = render(
      <SubagentsPane
        subagents={[spec, standards]}
        selectedId="chat-spec"
        parentTitle="moroo-banana #233"
        phone={false}
        onSelect={onSelect}
        onClose={onClose}
        onRespondPermission={onRespondPermission}
      />,
    );

    expect(el.textContent).toContain("Subagents (2)");
    expect(el.textContent).toContain("#233 Spec Review");
    expect(el.textContent).toContain("#233 Standards Review");
    expect(el.textContent).toContain("Findings from chat-spec");
    expect(el.textContent).toContain("Run git status");

    const allowBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow");
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });
    expect(onRespondPermission).toHaveBeenCalledWith("chat-spec", "perm-1", "allow_once");

    const stdTab = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("#233 Standards Review"));
    act(() => stdTab!.click());
    expect(onSelect).toHaveBeenCalledWith("chat-std");
  });

  it("renders mobile full-screen view with back-to-parent header", () => {
    const onClose = vi.fn();
    const spec = makeSubagent("chat-spec", { title: "#233 Spec Review" });

    const el = render(
      <SubagentsPane
        subagents={[spec]}
        selectedId="chat-spec"
        parentTitle="moroo-banana #233"
        phone
        onSelect={() => {}}
        onClose={onClose}
      />,
    );

    expect(el.querySelector(".subagents-screen-phone")).not.toBeNull();
    expect(el.textContent).toContain("#233 Spec Review");
    expect(el.textContent).toContain("moroo-banana #233");

    const backBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Back to parent chat"]');
    expect(backBtn).not.toBeNull();
    act(() => backBtn!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("loads an empty subagent session at most once across re-renders", () => {
    const onEnsureLoaded = vi.fn(async (_id: string) => {});
    const empty = makeSubagent("chat-empty", { messages: [] });

    render(
      <SubagentsPane
        subagents={[empty]}
        selectedId="chat-empty"
        parentTitle="Parent"
        phone={false}
        onSelect={() => {}}
        onClose={() => {}}
        onEnsureLoaded={onEnsureLoaded}
      />,
    );
    expect(onEnsureLoaded).toHaveBeenCalledTimes(1);

    // Re-render with a new callback reference and still-empty messages: must not loop.
    act(() => {
      root!.render(
        <SubagentsPane
          subagents={[makeSubagent("chat-empty", { messages: [] })]}
          selectedId="chat-empty"
          parentTitle="Parent"
          phone={false}
          onSelect={() => {}}
          onClose={() => {}}
          onEnsureLoaded={async (id) => onEnsureLoaded(id)}
        />,
      );
    });
    expect(onEnsureLoaded).toHaveBeenCalledTimes(1);
  });
});
