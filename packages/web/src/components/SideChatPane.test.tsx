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
});
