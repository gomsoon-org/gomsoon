// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, PermissionRequest } from "@gomsoon/protocol";
import { SideChatPane } from "./SideChatPane";

const messages: ChatMessage[] = [
  {
    id: "m1",
    role: "user",
    text: "Does atomic rename prevent concurrent overwrites?",
    timestamp: "2027-01-01T00:00:00.000Z",
    streaming: false,
    toolCalls: [],
  },
  {
    id: "m2",
    role: "assistant",
    text: "Use a serialized write queue with atomic rename.",
    timestamp: "2027-01-01T00:00:01.000Z",
    streaming: false,
    toolCalls: [],
  },
];

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("SideChatPane", () => {
  it("renders selected passage, shared-files indicator, quotes chosen answer, and handles approvals on desktop", () => {
    const onQuoteAnswer = vi.fn();
    const onRespondPermission = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const perm: PermissionRequest = {
      id: "perm-1",
      sessionId: "side-1",
      turnId: "turn-1",
      toolName: "Edit",
      summary: "Edit shared.ts",
      input: "{}",
      status: "pending",
      createdAt: "2027-01-01T00:00:02.000Z",
    };

    act(() => {
      root.render(
        <SideChatPane
          quote="Atomic rename alone does not prevent lost updates."
          contextCount={12}
          messages={messages}
          running={false}
          pendingPermissions={[perm]}
          phone={false}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onRespondPermission={onRespondPermission}
          onQuoteAnswer={onQuoteAnswer}
          onClose={onClose}
        />,
      );
    });

    expect(host.textContent).toContain("File changes are shared");
    expect(host.textContent).toContain("Includes main chat context (12)");
    expect(host.textContent).toContain("Atomic rename alone does not prevent lost updates.");

    const quoteBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Quote in main")!;
    act(() => quoteBtn.click());
    expect(onQuoteAnswer).toHaveBeenCalledWith("Use a serialized write queue with atomic rename.");

    const allowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
    act(() => allowBtn.click());
    expect(onRespondPermission).toHaveBeenCalledWith("perm-1", "allow_once");

    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close side chat"]')!;
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders dismissible dialog on phone and stops only the side turn when running", () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <SideChatPane
          quote="Selected passage"
          contextCount={4}
          messages={messages}
          running
          phone
          onSend={vi.fn().mockResolvedValue(undefined)}
          onCancel={onCancel}
          onQuoteAnswer={vi.fn()}
          onClose={onClose}
        />,
      );
    });

    expect(host.querySelector('[role="dialog"][aria-label="Side chat"]')).not.toBeNull();
    const stopBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Stop side turn")!;
    act(() => stopBtn.click());
    expect(onCancel).toHaveBeenCalledTimes(1);

    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close side chat"]')!;
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders confirmation message and question and passes confirmedForm when answering", () => {
    const onRespondPermission = vi.fn().mockResolvedValue(undefined);
    const perm: PermissionRequest = {
      id: "perm-confirm",
      sessionId: "side-1",
      turnId: "turn-1",
      toolName: "MCP google_helper",
      summary: "Google Helper requires one-time confirmation in an updated client.",
      confirmation: {
        message: "Google confirmation for main: create_event",
        question: "Allow this exact request once?",
      },
      status: "pending",
      createdAt: "2027-01-01T00:00:02.000Z",
    };

    act(() => {
      root.render(
        <SideChatPane
          quote="Selected passage"
          contextCount={2}
          messages={messages}
          running={false}
          pendingPermissions={[perm]}
          phone={false}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onRespondPermission={onRespondPermission}
          onQuoteAnswer={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    expect(host.textContent).toContain("Google confirmation for main: create_event");
    expect(host.textContent).toContain("Allow this exact request once?");
    expect(host.textContent).not.toContain("updated client");

    const allowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
    act(() => allowBtn.click());
    expect(onRespondPermission).toHaveBeenCalledWith("perm-confirm", "allow_once", true);
  });

  it("scrolls to the start of a long confirmation card, disables while pending, and surfaces response errors", async () => {
    let rejectRespond!: (err: Error) => void;
    const onRespondPermission = vi.fn(
      () => new Promise<void>((_resolve, reject) => { rejectRespond = reject; }),
    );
    const scrollIntoView = vi.fn();
    const perm: PermissionRequest = {
      id: "perm-long",
      sessionId: "side-1",
      turnId: "turn-1",
      toolName: "MCP google_helper",
      summary: "Google Helper requires one-time confirmation in an updated client.",
      confirmation: {
        message: "Google confirmation for main:\n" + "line\n".repeat(80),
        question: "Allow this exact request once?",
      },
      status: "pending",
      createdAt: "2027-01-01T00:00:02.000Z",
    };

    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      act(() => {
        root.render(
          <SideChatPane
            quote="Selected passage"
            contextCount={2}
            messages={messages}
            running={false}
            pendingPermissions={[perm]}
            phone={false}
            onSend={vi.fn().mockResolvedValue(undefined)}
            onCancel={vi.fn().mockResolvedValue(undefined)}
            onRespondPermission={onRespondPermission}
            onQuoteAnswer={vi.fn()}
            onClose={vi.fn()}
          />,
        );
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }

    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });

    const allowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
    act(() => allowBtn.click());
    expect(allowBtn.disabled).toBe(true);

    await act(async () => {
      rejectRespond(new Error("Owner approval required on local desktop"));
    });
    expect(allowBtn.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Owner approval required on local desktop");
  });

  it("shows one permission card at a time, scrolls only when the active confirmation ID changes, and scopes errors to the card", async () => {
    const scrollIntoView = vi.fn();
    const onRespondPermission = vi.fn().mockRejectedValueOnce(new Error("Denied remotely"));
    const p1: PermissionRequest = {
      id: "perm-a",
      sessionId: "side-1",
      turnId: "turn-1",
      toolName: "MCP google_helper",
      summary: "Fallback",
      confirmation: { message: "First card", question: "Allow first?" },
      status: "pending",
      createdAt: "2027-01-01T00:00:02.000Z",
    };
    const p2: PermissionRequest = {
      id: "perm-b",
      sessionId: "side-1",
      turnId: "turn-1",
      toolName: "MCP google_helper",
      summary: "Fallback",
      confirmation: { message: "Second card", question: "Allow second?" },
      status: "pending",
      createdAt: "2027-01-01T00:00:03.000Z",
    };

    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const renderProps = (msgs: ChatMessage[], perms: PermissionRequest[]) => (
        <SideChatPane
          quote="Selected passage"
          contextCount={2}
          messages={msgs}
          running={false}
          pendingPermissions={perms}
          phone={false}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onRespondPermission={onRespondPermission}
          onQuoteAnswer={vi.fn()}
          onClose={vi.fn()}
        />
      );
      act(() => root.render(renderProps(messages, [p1, p2])));
      expect(host.textContent).toContain("First card");
      expect(host.textContent).toContain("(+1 more)");
      expect(host.textContent).not.toContain("Second card");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // New message while reading p1 must not yank scroll back to the top of p1.
      act(() => root.render(renderProps([...messages, { ...messages[0]!, id: "m3" }], [p1, p2])));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // Error on p1 stays inside p1 and does not leak when p2 becomes current.
      const allowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
      await act(async () => allowBtn.click());
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Denied remotely");

      act(() => root.render(renderProps(messages, [p2])));
      expect(host.textContent).toContain("Second card");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });

  it("guards newly revealed confirmation cards against accidental double-taps after card replacement or withdrawal", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst!: () => void;
      const onRespondPermission = vi.fn(
        (id: string) =>
          id === "perm-normal"
            ? new Promise<void>((resolve) => { resolveFirst = resolve; })
            : Promise.resolve(),
      );
      const normalPerm: PermissionRequest = {
        id: "perm-normal",
        sessionId: "side-1",
        turnId: "turn-1",
        toolName: "Bash",
        summary: "Run ls",
        status: "pending",
        createdAt: "2027-01-01T00:00:02.000Z",
      };
      const googlePerm: PermissionRequest = {
        id: "perm-google",
        sessionId: "side-1",
        turnId: "turn-1",
        toolName: "MCP google_helper",
        summary: "Fallback",
        confirmation: { message: "Send email to Alice", question: "Allow once?" },
        status: "pending",
        createdAt: "2027-01-01T00:00:03.000Z",
      };
      const renderProps = (perms: PermissionRequest[]) => (
        <SideChatPane
          quote="Selected passage"
          contextCount={2}
          messages={messages}
          running={false}
          pendingPermissions={perms}
          phone={false}
          onSend={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn().mockResolvedValue(undefined)}
          onRespondPermission={onRespondPermission}
          onQuoteAnswer={vi.fn()}
          onClose={vi.fn()}
        />
      );

      act(() => root.render(renderProps([normalPerm, googlePerm])));
      const firstAllow = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
      act(() => firstAllow.click());
      expect(onRespondPermission).toHaveBeenCalledTimes(1);
      expect(onRespondPermission).toHaveBeenCalledWith("perm-normal", "allow_once");

      // Normal card disappears and Google confirmation replaces it before the first RPC finishes.
      act(() => root.render(renderProps([googlePerm])));
      expect(host.textContent).toContain("Send email to Alice");
      const googleAllow = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
      const googleDeny = [...host.querySelectorAll("button")].find((b) => b.textContent === "Deny")!;
      expect(googleAllow.disabled).toBe(true);
      expect(googleDeny.disabled).toBe(true);

      // Immediate second tap must not approve or deny the newly revealed card.
      act(() => {
        googleAllow.click();
        googleDeny.click();
      });
      expect(onRespondPermission).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFirst();
      });
      // Still guarded until the 500ms cooldown elapses.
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
      expect(onRespondPermission).toHaveBeenLastCalledWith("perm-google", "allow_once", true);

      // External withdrawal (card disappears briefly, then a different confirmation arrives within 500ms).
      const thirdPerm: PermissionRequest = {
        ...googlePerm,
        id: "perm-google-2",
        confirmation: { message: "Delete draft", question: "Allow delete?" },
      };
      act(() => root.render(renderProps([])));
      act(() => {
        vi.advanceTimersByTime(100);
      });
      act(() => root.render(renderProps([thirdPerm])));
      const thirdAllow = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow once")!;
      const thirdDeny = [...host.querySelectorAll("button")].find((b) => b.textContent === "Deny")!;
      expect(thirdAllow.disabled).toBe(true);
      expect(thirdDeny.disabled).toBe(true);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(thirdAllow.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
