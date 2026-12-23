import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatSessionStateSchema, type ChatSessionState, type ModelDescriptor } from "@gomsoon/protocol";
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

function render(overrides: Partial<ChatSessionState> = {}, models: ModelDescriptor[] = []) {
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
      models={models}
      draft=""
      onDraftChange={() => undefined}
      loading={false}
      sendError={null}
      onSendTurn={async () => undefined}
      onChangeSettings={async () => undefined}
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

const CODEX_MODELS: ModelDescriptor[] = [
  {
    id: "gpt-a",
    label: "GPT A",
    provider: "codex",
    isDefault: true,
    supportsReasoningEffort: true,
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "low",
  },
];

/** The text of the selected option of one of the composer's lists. */
const chosen = (html: string, label: string) =>
  new RegExp(`aria-label="${label}"[^>]*>.*?selected="">([^<]*)<`).exec(html)?.[1];

describe("ChatTimeline chat settings", () => {
  it("shows the chat's model, effort and access, and marks full access", () => {
    const html = render(
      { provider: "codex", model: "gpt-a", reasoningEffort: "high", mode: "full" },
      CODEX_MODELS,
    );
    expect([chosen(html, "Model"), chosen(html, "Effort"), chosen(html, "Access mode")]).toEqual([
      "GPT A",
      "High",
      "Full access",
    ]);
    expect(html).toContain("ws-composer-box full-access");
    expect(render({ provider: "codex", mode: "auto" }, CODEX_MODELS)).not.toContain("full-access");
  });

  it("offers full access to Codex only", () => {
    expect(render({ provider: "codex" }, CODEX_MODELS)).toContain('value="full"');
    expect(render({ provider: "claude" })).not.toContain('value="full"');
  });

  it("names no model for an imported chat that has none", () => {
    const html = render({ provider: "codex", importedAt: T(1) }, CODEX_MODELS);
    expect(chosen(html, "Model")).toBe("Default model");
    expect(html).not.toContain('aria-label="Effort"');
    // Before its first message the Codex config decides, and an effort can still be picked.
    const fresh = render({ provider: "codex", messages: [] }, CODEX_MODELS);
    expect(chosen(fresh, "Model")).toBe("Default model");
    expect(chosen(fresh, "Effort")).toBe("Default effort");
  });

  it("names no model for a Codex chat whose thread has one the app was not told", () => {
    const messages = [
      { id: "m1", role: "user" as const, text: "hi", timestamp: T(1), streaming: false, toolCalls: [] },
    ];
    expect(chosen(render({ provider: "codex", messages }, CODEX_MODELS), "Model")).toBe("Default model");
  });

  it("names the account that does not have the chosen model", () => {
    const html = render({
      status: "error",
      error: "gpt-a is not available on the account in use.",
      errorAccountLabel: "Work Team",
    });
    expect(html.replace(/<!-- -->/g, "")).toContain("account in use. Account: Work Team.");
  });

  it("keeps the settings fixed while a reply waits for quota", () => {
    const html = render(
      { provider: "codex", model: "gpt-a", status: "waiting_for_quota", quotaWait: WAIT },
      CODEX_MODELS,
    );
    for (const label of ["Model", "Effort", "Access mode"]) {
      expect(html).toMatch(new RegExp(`aria-label="${label}"[^>]*disabled=""`));
    }
  });
});
