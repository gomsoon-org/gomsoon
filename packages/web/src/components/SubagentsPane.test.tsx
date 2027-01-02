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

  it("renders confirmation details and passes confirmedForm when answering a subagent form", async () => {
    const onRespondPermission = vi.fn(async () => {});
    const sub = makeSubagent("chat-sub", {
      title: "Calendar Helper",
      status: "waiting_permission",
      pendingPermissions: [
        {
          id: "perm-confirm",
          sessionId: "chat-sub",
          turnId: "turn-1",
          status: "pending",
          toolName: "MCP google_helper",
          summary: "Google Helper requires one-time confirmation in an updated client.",
          confirmation: {
            message: "Google confirmation for main: update_event",
            question: "Allow this exact request once?",
          },
          createdAt: "2027-01-01T10:01:00.000Z",
        },
      ],
    });

    const el = render(
      <SubagentsPane
        subagents={[sub]}
        selectedId="chat-sub"
        parentTitle="Parent"
        phone={false}
        onSelect={() => {}}
        onClose={() => {}}
        onRespondPermission={onRespondPermission}
      />,
    );

    expect(el.textContent).toContain("Google confirmation for main: update_event");
    expect(el.textContent).toContain("Allow this exact request once?");
    expect(el.textContent).not.toContain("updated client");

    const allowBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once")!;
    await act(async () => {
      allowBtn.click();
    });
    expect(onRespondPermission).toHaveBeenCalledWith("chat-sub", "perm-confirm", "allow_once", true);
  });

  it("scrolls to the start of a long confirmation card, disables while pending, and surfaces response errors", async () => {
    let rejectRespond!: (err: Error) => void;
    const onRespondPermission = vi.fn(
      () => new Promise<void>((_resolve, reject) => { rejectRespond = reject; }),
    );
    const scrollIntoView = vi.fn();
    const sub = makeSubagent("chat-sub-long", {
      title: "Calendar Helper",
      status: "waiting_permission",
      pendingPermissions: [
        {
          id: "perm-long",
          sessionId: "chat-sub-long",
          turnId: "turn-1",
          status: "pending",
          toolName: "MCP google_helper",
          summary: "Google Helper requires one-time confirmation in an updated client.",
          confirmation: {
            message: "Google confirmation for main:\n" + "line\n".repeat(80),
            question: "Allow this exact request once?",
          },
          createdAt: "2027-01-01T10:01:00.000Z",
        },
      ],
    });

    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    let el!: HTMLDivElement;
    try {
      el = render(
        <SubagentsPane
          subagents={[sub]}
          selectedId="chat-sub-long"
          parentTitle="Parent"
          phone={false}
          onSelect={() => {}}
          onClose={() => {}}
          onRespondPermission={onRespondPermission}
        />,
      );
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }

    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });

    const allowBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once")!;
    act(() => allowBtn.click());
    expect(allowBtn.disabled).toBe(true);

    await act(async () => {
      rejectRespond(new Error("Owner approval required on local desktop"));
    });
    expect(allowBtn.disabled).toBe(false);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Owner approval required on local desktop");
  });

  it("shows one card at a time and keeps response errors isolated per permission ID across subagent switches", async () => {
    const scrollIntoView = vi.fn();
    const onRespondPermission = vi.fn().mockRejectedValueOnce(new Error("Card A failed"));
    const subA = makeSubagent("chat-a", {
      title: "Agent A",
      status: "waiting_permission",
      pendingPermissions: [
        {
          id: "perm-a",
          sessionId: "chat-a",
          turnId: "turn-1",
          status: "pending",
          toolName: "MCP google_helper",
          summary: "Fallback",
          confirmation: { message: "Card A body", question: "Allow A?" },
          createdAt: "2027-01-01T10:01:00.000Z",
        },
        {
          id: "perm-a2",
          sessionId: "chat-a",
          turnId: "turn-1",
          status: "pending",
          toolName: "Bash",
          summary: "Second pending",
          createdAt: "2027-01-01T10:01:01.000Z",
        },
      ],
    });
    const subB = makeSubagent("chat-b", {
      title: "Agent B",
      status: "waiting_permission",
      pendingPermissions: [
        {
          id: "perm-b",
          sessionId: "chat-b",
          turnId: "turn-1",
          status: "pending",
          toolName: "MCP google_helper",
          summary: "Fallback",
          confirmation: { message: "Card B body", question: "Allow B?" },
          createdAt: "2027-01-01T10:01:02.000Z",
        },
      ],
    });

    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const el = render(
        <SubagentsPane
          subagents={[subA, subB]}
          selectedId="chat-a"
          parentTitle="Parent"
          phone={false}
          onSelect={() => {}}
          onClose={() => {}}
          onRespondPermission={onRespondPermission}
        />,
      );
      expect(el.textContent).toContain("Card A body");
      expect(el.textContent).toContain("(+1 more)");
      expect(el.textContent).not.toContain("Second pending");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      const allowBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once")!;
      await act(async () => allowBtn.click());
      expect(el.querySelector('[role="alert"]')?.textContent).toContain("Card A failed");

      // Switching to Agent B must not show Agent A's error, and must scroll to Card B's top.
      act(() => {
        root!.render(
          <SubagentsPane
            subagents={[subA, subB]}
            selectedId="chat-b"
            parentTitle="Parent"
            phone={false}
            onSelect={() => {}}
            onClose={() => {}}
            onRespondPermission={onRespondPermission}
          />,
        );
      });
      expect(el.textContent).toContain("Card B body");
      expect(el.querySelector('[role="alert"]')).toBeNull();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });

  it("guards newly revealed confirmation cards against accidental double-taps on desktop and phone", async () => {
    vi.useFakeTimers();
    try {
      for (const phone of [false, true]) {
        let resolveFirst!: () => void;
        const onRespondPermission = vi.fn(
          (_sid: string, id: string) =>
            id === "perm-normal"
              ? new Promise<void>((resolve) => { resolveFirst = resolve; })
              : Promise.resolve(),
        );
        const normalPerm = {
          id: "perm-normal",
          sessionId: "chat-sub",
          turnId: "turn-1",
          status: "pending" as const,
          toolName: "Bash",
          summary: "Run ls",
          createdAt: "2027-01-01T10:01:00.000Z",
        };
        const googlePerm = {
          id: "perm-google",
          sessionId: "chat-sub",
          turnId: "turn-1",
          status: "pending" as const,
          toolName: "MCP google_helper",
          summary: "Fallback",
          confirmation: { message: "Update calendar event", question: "Allow once?" },
          createdAt: "2027-01-01T10:01:01.000Z",
        };
        const renderWith = (perms: ChatSessionState["pendingPermissions"]) => (
          <SubagentsPane
            subagents={[makeSubagent("chat-sub", { status: "waiting_permission", pendingPermissions: perms })]}
            selectedId="chat-sub"
            parentTitle="Parent"
            phone={phone}
            onSelect={() => {}}
            onClose={() => {}}
            onRespondPermission={onRespondPermission}
          />
        );

        const el = render(renderWith([normalPerm, googlePerm]));
        const firstAllow = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow")!;
        act(() => firstAllow.click());
        expect(onRespondPermission).toHaveBeenCalledTimes(1);
        expect(onRespondPermission).toHaveBeenCalledWith("chat-sub", "perm-normal", "allow_once");

        // Card swaps to Google confirmation before the first response resolves.
        act(() => root!.render(renderWith([googlePerm])));
        const googleAllow = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Allow once")!;
        const googleDeny = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Deny")!;
        expect(googleAllow.disabled).toBe(true);
        expect(googleDeny.disabled).toBe(true);

        act(() => {
          googleAllow.click();
          googleDeny.click();
        });
        expect(onRespondPermission).toHaveBeenCalledTimes(1);

        await act(async () => {
          resolveFirst();
        });
        expect(googleAllow.disabled).toBe(true);

        act(() => {
          vi.advanceTimersByTime(500);
        });
        expect(googleAllow.disabled).toBe(false);
        expect(googleDeny.disabled).toBe(false);

        await act(async () => {
          googleAllow.click();
        });
        expect(onRespondPermission).toHaveBeenCalledTimes(2);
        expect(onRespondPermission).toHaveBeenLastCalledWith("chat-sub", "perm-google", "allow_once", true);

        // Clean up container before next viewport iteration.
        act(() => root!.unmount());
        root = null;
        container?.remove();
        container = null;
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
