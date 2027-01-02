// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSessionState, SessionGoalState } from "@gomsoon/protocol";
import { applyChatWsEvent } from "../workspace-state";
import { PlanReviewPane } from "./PlanReviewPane";
import { SessionGoalBar } from "./SessionGoalBar";

const sampleGoal: SessionGoalState = {
  goal: "Implement webhook idempotency and retry guard",
  planDocument: "## Implementation plan\n\n- Add idempotency key table\n- Guard duplicate retries",
  steps: [
    { content: "Inspect webhook schema", status: "completed" },
    { content: "Add idempotency migration", status: "completed" },
    { content: "Implement retry guard", status: "in_progress" },
    { content: "Add integration tests", status: "pending" },
  ],
  reviewStatus: "pending",
  updatedBy: "agent",
  updatedAt: "2027-01-02T07:00:00.000Z",
};

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionGoalBar", () => {
  it("renders nothing when no session goal is configured (zero overhead)", () => {
    act(() => {
      root.render(
        <SessionGoalBar
          sessionGoal={undefined}
          collapsed={false}
          planOpen={false}
          onToggleCollapsed={vi.fn()}
          onTogglePlan={vi.fn()}
          onClear={vi.fn()}
        />,
      );
    });
    expect(host.innerHTML).toBe("");
  });

  it("displays goal summary, progress, review badge, and supports collapse and clear interactions", () => {
    const onTogglePlan = vi.fn();
    const onClear = vi.fn();

    function Harness() {
      const [collapsed, setCollapsed] = useState(false);
      return (
        <SessionGoalBar
          sessionGoal={sampleGoal}
          collapsed={collapsed}
          planOpen={false}
          onToggleCollapsed={() => setCollapsed((v) => !v)}
          onTogglePlan={onTogglePlan}
          onClear={onClear}
        />
      );
    }

    act(() => root.render(<Harness />));
    expect(host.textContent).toContain("Implement webhook idempotency and retry guard");
    expect(host.textContent).toContain("2/4");
    expect(host.textContent).toContain("Pending review");

    const collapseBtn = host.querySelector<HTMLButtonElement>('[aria-label="Collapse goal bar"]')!;
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    act(() => collapseBtn.click());

    const expandBtn = host.querySelector<HTMLButtonElement>('[aria-label="Expand goal bar"]')!;
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".goal-bar.is-collapsed")).not.toBeNull();

    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Clear session goal"]')!.click());
    expect(onClear).toHaveBeenCalledOnce();

    const planBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Plan")!;
    act(() => planBtn.click());
    expect(onTogglePlan).toHaveBeenCalledOnce();
  });
});

describe("PlanReviewPane", () => {
  it("renders checklist progress and submits approval and change requests with notes", async () => {
    const onApprove = vi.fn(async () => {});
    const onRequestChanges = vi.fn(async () => {});
    const onClear = vi.fn(async () => {});
    const onClose = vi.fn();

    act(() => {
      root.render(
        <PlanReviewPane
          sessionGoal={sampleGoal}
          phone={false}
          onApprove={onApprove}
          onRequestChanges={onRequestChanges}
          onClear={onClear}
          onClose={onClose}
        />,
      );
    });

    expect(host.textContent).toContain("Plan Review");
    expect(host.textContent).toContain("2/4 (50%)");
    expect(host.textContent).toContain("Implement retry guard");
    expect(host.textContent).toContain("Add idempotency key table");

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Plan revision or approval note"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "Move integration tests before step 3",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const reviseBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Request Changes")!;
    await act(async () => {
      reviseBtn.click();
    });
    expect(onRequestChanges).toHaveBeenCalledWith("Move integration tests before step 3");
    expect(textarea.value).toBe("");

    const approveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Approve & Run")!;
    await act(async () => {
      approveBtn.click();
    });
    expect(onApprove).toHaveBeenCalledWith("");
  });

  it("renders as a modal bottom sheet on phone viewports and closes on Escape or Clear", async () => {
    const onClear = vi.fn(async () => {});
    const onClose = vi.fn();

    act(() => {
      root.render(
        <PlanReviewPane
          sessionGoal={sampleGoal}
          phone
          onApprove={vi.fn(async () => {})}
          onRequestChanges={vi.fn(async () => {})}
          onClear={onClear}
          onClose={onClose}
        />,
      );
    });

    expect(host.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(host.querySelector(".plan-pane-phone")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledOnce();

    const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Clear")!;
    await act(async () => {
      clearBtn.click();
    });
    expect(onClear).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("workspace-state chat_plan live sync", () => {
  it("syncs incoming chat_plan entries into sessionGoal.steps and resets revision_requested to pending", () => {
    const session: ChatSessionState = {
      sessionId: "sess-1",
      workspaceId: "ws-1",
      provider: "claude",
      title: "Webhook task",
      cwd: "/repo",
      mode: "auto",
      status: "running",
      revision: 3,
      pendingPermissions: [],
      messages: [
        {
          id: "msg-1",
          role: "assistant",
          text: "Updating plan...",
          timestamp: "2027-01-02T07:00:00.000Z",
          streaming: true,
          toolCalls: [],
        },
      ],
      sessionGoal: {
        ...sampleGoal,
        reviewStatus: "revision_requested",
        reviewNote: "Reorder tests",
      },
      transcriptTruncated: false,
      updatedAt: "2027-01-02T07:00:00.000Z",
    };

    const next = applyChatWsEvent(
      { "sess-1": session },
      {
        type: "chat_plan",
        sessionId: "sess-1",
        turnId: "turn-1",
        messageId: "msg-1",
        revision: 4,
        plan: {
          entries: [
            { content: "Inspect webhook schema", status: "completed" },
            { content: "Add integration tests", status: "in_progress" },
          ],
        },
      },
    );

    const updated = next["sess-1"]!;
    expect(updated.sessionGoal?.goal).toBe(sampleGoal.goal);
    expect(updated.sessionGoal?.steps).toHaveLength(2);
    expect(updated.sessionGoal?.steps[1]?.content).toBe("Add integration tests");
    expect(updated.sessionGoal?.reviewStatus).toBe("pending");
    expect(updated.sessionGoal?.reviewNote).toBeUndefined();
  });
});
