import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState } from "@gomsoon/protocol";
import { findButton } from "../test-support/find-button";
import { ChatTimeline } from "./ChatTimeline";
import { QuotaWaitCardView } from "./QuotaWaitCard";

const T = (minute: number) => `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z`;
const WAIT = {
  waitToken: "wait-1",
  turnId: "t2",
  provider: "claude" as const,
  targetAccountId: "work",
  targetAccountLabel: "Work Team",
  resumeAt: T(42),
  startedAt: T(0),
};

function render(overrides: Partial<ChatSessionState> = {}) {
  const session = ChatSessionStateSchema.parse({
    sessionId: "s1",
    workspaceId: "w1",
    provider: "claude",
    title: "Chat",
    cwd: "/repo",
    updatedAt: T(0),
    messages: [
      { id: "u1", role: "user", text: "First question", timestamp: T(0) },
      { id: "a1", role: "assistant", text: "First answer", timestamp: T(0) },
      { id: "u2", role: "user", text: "Second question", timestamp: T(5) },
      { id: "a2", role: "assistant", text: "", timestamp: T(5), streaming: true },
    ],
    ...overrides,
  });
  return renderToStaticMarkup(
    <ChatTimeline
      session={session}
      models={[]}
      draft=""
      onDraftChange={() => undefined}
      loading={false}
      sendError={null}
      onSendTurn={async () => undefined}
      onCancelTurn={async () => undefined}
      onRespondPermission={async () => undefined}
      onRetryAccount={async () => null}
    />,
  );
}

describe("ChatTimeline account events", () => {
  it("shows a switch notice between the reply it happened in and the next message", () => {
    const html = render({
      accountSwitches: [
        {
          id: "sw1",
          turnId: "t1",
          provider: "claude",
          fromAccountId: "personal",
          fromAccountLabel: "Personal Max",
          toAccountId: "work",
          toAccountLabel: "Work Team",
          reason: "quota_exhausted",
          continuityMode: "native_resume",
          timestamp: T(2),
        },
      ],
    });
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replaceAll(" :", ":");
    expect(text).toContain(
      "Switched from Personal Max to Work Team: quota limit reached. Session resumed.",
    );
    expect(text.indexOf("First answer")).toBeLessThan(text.indexOf("Switched from"));
    expect(text.indexOf("Switched from")).toBeLessThan(text.indexOf("Second question"));
  });

  it("shows the wait card instead of a streaming reply and keeps the composer open", () => {
    const html = render({ status: "waiting_for_quota", quotaWait: WAIT });
    expect(html).toContain("Waiting for quota.");
    expect(html).toContain("Work Team");
    expect(html).not.toContain("Streaming…");
    expect(html).not.toContain("Thinking…");
    expect(html).not.toContain("Stop turn");
    expect(html).toContain('aria-label="Prompt input"');
    expect(html).toContain("Send");
  });

  it("announces a switch and a wait to screen readers without the countdown", () => {
    const announced = (session: Parameters<typeof render>[0]) =>
      [...render(session).matchAll(/role="status">([^<]*)</g)].map((m) => m[1]);
    expect(announced({ status: "running" })).toEqual(["", ""]);
    expect(
      announced({
        accountSwitches: [
          {
            id: "sw-1",
            provider: "claude",
            turnId: "t1",
            fromAccountId: "a",
            fromAccountLabel: "Personal Max",
            toAccountId: "b",
            toAccountLabel: "Work Team",
            reason: "quota_exhausted",
            continuityMode: "context_handoff",
            timestamp: T(2),
          },
        ],
      })[0],
    ).toBe("Switched from Personal Max to Work Team: quota limit reached. Chat history carried over.");
    expect(announced({ status: "waiting_for_quota", quotaWait: WAIT })).toEqual([
      "",
      expect.stringMatching(/^Waiting for quota until .*\. Work Team resets first\.$/),
    ]);
  });

  it("shows no wait card once the wait has ended", () => {
    expect(render({ status: "running", quotaWait: null })).not.toContain("Waiting for quota.");
  });
});

describe("QuotaWaitCardView", () => {
  const view = (overrides: Partial<Parameters<typeof QuotaWaitCardView>[0]> = {}) => ({
    wait: WAIT,
    nowMs: Date.parse(T(0)),
    busy: null,
    error: null,
    onRetry: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  });
  const markup = (props: ReturnType<typeof view>) =>
    renderToStaticMarkup(<QuotaWaitCardView {...props} />);

  it("counts down to the resume time", () => {
    expect(markup(view())).toContain("42m 00s");
    expect(markup(view({ nowMs: Date.parse(T(41)) + 55_000 }))).toContain("5s");
    expect(markup(view({ nowMs: Date.parse(T(43)) }))).toContain("Resuming");
  });

  it("retries the waiting account and cancels the wait", () => {
    const props = view();
    findButton(QuotaWaitCardView(props), "Retry now").props.onClick();
    expect(props.onRetry).toHaveBeenCalledOnce();
    expect(props.onCancel).not.toHaveBeenCalled();
    findButton(QuotaWaitCardView(props), "Cancel").props.onClick();
    expect(props.onCancel).toHaveBeenCalledOnce();
  });

  it("blocks repeated clicks while a request runs and shows a failed retry", () => {
    expect(findButton(QuotaWaitCardView(view({ busy: "retry" })), "Retrying…").props.disabled).toBe(true);
    expect(findButton(QuotaWaitCardView(view({ busy: "cancel" })), "Cancelling…").props.disabled).toBe(true);
    expect(markup(view({ error: "Daemon unreachable" }))).toMatch(/role="alert"[^>]*>[^<]*Daemon unreachable/);
  });
});
