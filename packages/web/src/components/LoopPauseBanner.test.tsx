// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatSessionState, LoopPauseState } from "@gomsoon/protocol";
import { LoopPauseBanner } from "./LoopPauseBanner";
import { applyChatWsEvent, type ClientChatSessionState } from "../workspace-state";
import { checkRemoteMessage } from "../remote-messages";

const SAMPLE_PAUSE: LoopPauseState = {
  id: "loop-1",
  toolName: "Bash",
  toolCategory: "command",
  command: "npm test -- migration.spec.ts",
  errorSnippet: "ECONNREFUSED 127.0.0.1:5432",
  consecutiveFailures: 3,
  threshold: 3,
  pausedAt: "2027-01-03T00:00:00.000Z",
};

describe("LoopPauseBanner and loop WS state", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders summary and invokes Resume and Dismiss handlers", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onResume = vi.fn(async () => {});
    const onDismiss = vi.fn(async () => {});
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <LoopPauseBanner pause={SAMPLE_PAUSE} onResume={onResume} onDismiss={onDismiss} />,
      );
    });

    expect(container.textContent).toContain("LOOP GUARD PAUSED");
    expect(container.textContent).toContain("Bash failed 3 times with the same error");
    expect(container.textContent).toContain("npm test -- migration.spec.ts → ECONNREFUSED 127.0.0.1:5432");

    const resumeBtn = container.querySelector<HTMLButtonElement>(".ws-loop-resume-btn")!;
    await act(async () => {
      resumeBtn.click();
    });
    expect(onResume).toHaveBeenCalledTimes(1);

    // Re-render to test Dismiss independently
    await act(async () => {
      root.render(
        <LoopPauseBanner
          key="dismiss-check"
          pause={SAMPLE_PAUSE}
          onResume={onResume}
          onDismiss={onDismiss}
        />,
      );
    });
    const dismissBtn = container.querySelector<HTMLButtonElement>(".ws-loop-dismiss-btn")!;
    await act(async () => {
      dismissBtn.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("updates session state on chat_loop_paused and chat_loop_resolved and validates remote frames", () => {
    const baseSession: ChatSessionState = {
      sessionId: "chat-1",
      workspaceId: "ws-1",
      provider: "claude",
      title: "Migration",
      cwd: "/tmp/repo",
      mode: "ask",
      status: "idle",
      revision: 4,
      pendingPermissions: [],
      messages: [],
      transcriptTruncated: false,
      createdAt: "2027-01-03T00:00:00.000Z",
      updatedAt: "2027-01-03T00:00:00.000Z",
    };

    const pausedEvent = {
      type: "chat_loop_paused" as const,
      sessionId: "chat-1",
      pause: SAMPLE_PAUSE,
      revision: 5,
    };
    expect(checkRemoteMessage(pausedEvent).message).not.toBeNull();

    let map: Record<string, ClientChatSessionState> = { "chat-1": baseSession };
    map = applyChatWsEvent(map, pausedEvent);
    expect(map["chat-1"]?.loopPause).toEqual(SAMPLE_PAUSE);
    expect(map["chat-1"]?.sidebarOutcome).toBe("needs_input");

    const resolvedEvent = {
      type: "chat_loop_resolved" as const,
      sessionId: "chat-1",
      pauseId: "loop-1",
      action: "resumed" as const,
      revision: 6,
    };
    expect(checkRemoteMessage(resolvedEvent).message).not.toBeNull();

    map = applyChatWsEvent(map, resolvedEvent);
    expect(map["chat-1"]?.loopPause).toBeNull();
    expect(map["chat-1"]?.sidebarOutcome).toBeUndefined();
  });
});
