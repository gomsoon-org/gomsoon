import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ChatSessionStateSchema,
  ProviderCatalogSnapshotSchema,
  accessModesFor,
  type ChatSessionProvider,
  type ChatSessionState,
  type ModelDescriptor,
  type ProviderCatalogSnapshot,
} from "@gomsoon/protocol";
import { findButton } from "../test-support/find-button";
import { AppErrorView } from "./AppErrorBoundary";
import { ChatErrorView } from "./ChatError";
import { usableProviders } from "./ChatSettings";
import { RewindDialog } from "./RewindDialog";
import { ChatTimeline } from "./ChatTimeline";
import { heldChoices } from "../lib/provider-switch";
import { draftWithPrompt } from "./InterruptedNotice";
import { OlderMessagesView } from "./OlderMessages";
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

function render(overrides: Partial<ChatSessionState> = {}, catalogs: ProviderCatalogSnapshot[] = []) {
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
      worktreeBase="origin/main"
      mainFolderAvailable
      catalogs={catalogs}
      draft=""
      onDraftChange={() => undefined}
      loading={false}
      sendError={null}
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
}

it("shows the folder picker above the composer only for repository drafts", () => {
  const draft = render({ messages: [], newWorktreeOnSend: true });
  expect(draft).toContain("A new worktree will be created on send.");
  expect(draft).toMatch(/value="worktree" selected="">New worktree/);
  expect(draft).toContain("Main folder");
  expect(draft).toContain("from origin/main");
  expect(draft.indexOf("ws-first-folder")).toBeLessThan(draft.indexOf("ws-composer-box"));
  expect(render({ messages: [] })).not.toContain("ws-first-folder");
  expect(render()).not.toContain("ws-first-folder");
});

describe("a chat with a part on the paired Mac", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  it("does not claim to start where the loaded part starts", () => {
    const part = { transcriptTruncated: true, importedAt: T(0) };
    expect(render({ ...part, hasOlderMessages: true })).toContain('class="ws-older"');
    expect(render({ ...part, hasOlderMessages: true })).not.toContain("History imported");
    expect(render({ ...part, hasOlderMessages: false })).toContain("History imported");
    expect(render()).not.toContain('class="ws-older"');
  });

  it("says that earlier messages load, or could not be loaded", () => {
    const view = (state: "idle" | "loading" | "failed", onRetry = () => undefined) =>
      OlderMessagesView({ state, onRetry });
    expect(renderToStaticMarkup(view("loading"))).toContain("Loading earlier messages…");
    expect(renderToStaticMarkup(view("idle"))).not.toContain("Loading");
    const retry = vi.fn();
    findButton(view("failed", retry), "Try again").props.onClick();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("says that a reply was interrupted, and offers its message only at the end of the chat", () => {
    const messages = [
      { id: "u1", role: "user" as const, text: "Fix it", timestamp: T(0), streaming: false, toolCalls: [] },
      { id: "a1", role: "assistant" as const, text: "I am", timestamp: T(0), streaming: false, toolCalls: [], interrupted: true },
    ];
    expect(text(render({ messages }))).toContain("Interrupted. Gomsoon stopped before this reply was finished. Edit and resend");
    expect(render({ messages, status: "running" })).not.toContain("Edit and resend");
    const cut = messages.map((m) => ({ ...m, ...(m.role === "user" ? { omitted: { textChars: 9, toolCalls: 0 } } : {}) }));
    expect(render({ messages: cut })).toContain("Interrupted.");
    expect(render({ messages: cut })).not.toContain("Edit and resend");
    const later = [...messages, { ...messages[0]!, id: "u2", text: "Go on" }];
    expect(render({ messages: later })).toContain("Interrupted.");
    expect(render({ messages: later })).not.toContain("Edit and resend");
  });

  it("puts the message back without losing what is being written", () => {
    expect(draftWithPrompt("  ", "Fix it")).toBe("Fix it");
    expect(draftWithPrompt("Also this\n", "Fix it")).toBe("Also this\n\nFix it");
    expect(draftWithPrompt("Also this\n\nFix it", "Fix it")).toBe("Also this\n\nFix it");
  });

  it("shows a wait for quota without an account", () => {
    const html = render({
      status: "waiting_for_quota",
      quotaWait: { ...WAIT, targetAccountId: undefined, targetAccountLabel: "An account" },
    });
    expect(text(html)).toMatch(/The reply goes on at .*\. A new message also ends the wait\./);
    expect(html).not.toContain("An account");
    expect(html).not.toContain("Retry now");
    expect(html).toContain("Cancel");
  });
});

describe("what cannot be shown", () => {
  it("is replaced in the chat only, with a way to load it again", () => {
    const reload = vi.fn();
    const view = ChatErrorView({ loading: false, error: "Could not load it: out of touch.", onReload: reload });
    expect(renderToStaticMarkup(view)).toContain("Could not load it: out of touch.");
    findButton(view, "Load again").props.onClick();
    expect(reload).toHaveBeenCalledOnce();
    expect(findButton(ChatErrorView({ loading: true, error: null, onReload: reload }), "Loading…").props.disabled).toBe(true);
  });

  it("offers to disconnect only from a paired Mac", () => {
    const disconnect = vi.fn();
    const error = new TypeError("messages is not a list");
    const paired = AppErrorView({ error, onRetry: () => undefined, onDisconnect: disconnect });
    expect(renderToStaticMarkup(paired)).toContain("TypeError: messages is not a list");
    findButton(paired, "Disconnect").props.onClick();
    expect(disconnect).toHaveBeenCalledOnce();
    const local = renderToStaticMarkup(AppErrorView({ error, onRetry: () => undefined, onDisconnect: null }));
    expect(local).toContain("Try again");
    expect(local).not.toContain("Disconnect");
    expect(local).not.toContain("paired Mac");
  });
});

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
    expect(html).not.toContain("■ Stop");
    expect(html).toContain('aria-label="Prompt input"');
    expect(html).toContain("Steer <kbd>");
    expect(html).toContain("Queue <kbd>");
  });

  it("announces a switch and a wait to screen readers without the countdown", () => {
    const announced = (session: Parameters<typeof render>[0]) =>
      [...render(session).matchAll(/role="status">([^<]*)</g)].map((m) => m[1]);
    expect(announced({ status: "running" })).toEqual(["", "", "", ""]);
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
      "",
      "",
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

const report = (provider: ChatSessionProvider, models: ModelDescriptor[], extra: object = {}) =>
  ProviderCatalogSnapshotSchema.parse({
    provider,
    enabled: true,
    available: true,
    binaryPath: "/bin/x",
    models,
    discoveredAt: T(0),
    accessModes: accessModesFor(provider),
    ...extra,
  });
const CODEX = report("codex", CODEX_MODELS);
const CLAUDE = report("claude", [{ ...CODEX_MODELS[0]!, id: "opus", label: "Opus", provider: "claude" }]);

/** What the two buttons under the message box say. */
const picked = (html: string) =>
  ["AI and model", "Permissions"].map((name) => new RegExp(`aria-label="${name}: ([^"]*)"`).exec(html)?.[1]);

describe("ChatTimeline chat settings", () => {
  it("shows the chat's AI, model, effort and permission, and marks full access", () => {
    const html = render({ provider: "codex", model: "gpt-a", reasoningEffort: "high", mode: "full" }, [CODEX]);
    expect(picked(html)).toEqual(["Codex, GPT A, high", "Full access"]);
    expect(html).toContain("ws-composer-box full-access");
    expect(render({ provider: "codex", mode: "auto" }, [CODEX])).not.toContain("full-access");
  });

  it("says what an older chat really runs with", () => {
    expect(picked(render({ provider: "claude", mode: "auto" }, [CLAUDE]))[1]).toBe("Bypass permissions");
    expect(picked(render({ provider: "codex", mode: "auto" }, [CODEX]))[1]).toBe("Project only");
  });

  it("names the default before the first message, and no model for a chat that has its own", () => {
    expect(picked(render({ provider: "codex", messages: [] }, [CODEX]))[0]).toBe("Codex, GPT A, low");
    expect(picked(render({ provider: "codex", importedAt: T(1) }, [CODEX]))[0]).toBe("Codex, Current model");
    expect(picked(render({ provider: "codex" }, [CODEX]))[0]).toBe("Codex, Current model");
  });

  it("offers a registered provider and keeps a removed provider in the transcript", () => {
    const extra = { ...CODEX, provider: "custom-cli", accessModes: ["ask"] };
    expect(usableProviders([CLAUDE, extra], "old-cli")).toEqual(["claude", "custom-cli", "old-cli"]);
    expect(picked(render({ provider: "old-cli", mode: "ask", model: "old-model" }))[0]).toBe("old-cli, old-model");
  });

  it("offers only the AIs that can run and can take over a chat", () => {
    const gemini = report("gemini", [], { available: false });
    const old = report("antigravity", CODEX_MODELS, { accessModes: undefined });
    expect(usableProviders([CLAUDE, CODEX, gemini, old], "claude")).toEqual(["claude", "codex"]);
    // The chat's own is always there, whatever its state.
    expect(usableProviders([CLAUDE, gemini], "gemini")).toEqual(["claude", "gemini"]);
  });

  it("shows a switch that waits for the next message, and who wrote what after it", () => {
    heldChoices.set("s1", { provider: "codex", model: "gpt-a", reasoningEffort: "high", mode: "review", seen: { provider: "claude", mode: "review" } });
    const waiting = render({ provider: "claude", mode: "review" }, [CLAUDE, CODEX]);
    heldChoices.delete("s1");
    // Once on show, and once in a live region that was there before.
    expect(waiting.match(/>Switches to Codex on your next message</g)).toHaveLength(2);
    expect(picked(waiting)).toEqual(["Codex, GPT A, high", "Auto-review"]);

    const message = (id: string, role: "user" | "assistant", provider?: ChatSessionProvider) => ({
      id, role, provider, text: id, timestamp: T(1), streaming: false, toolCalls: [],
    });
    const html = render(
      {
        provider: "codex",
        messages: [message("u1", "user"), message("a1", "assistant", "claude"), message("u2", "user"), message("a2", "assistant", "codex")],
      },
      [CLAUDE, CODEX],
    ).replace(/<!-- -->/g, "");
    expect(html).toContain("Switched from Claude Code to Codex");
    expect([...html.matchAll(/ws-msg-author assistant">([^<]*)</g)].map((m) => m[1])).toEqual(["Claude Code", "Codex"]);
  });

  it("names the account that does not have the chosen model", () => {
    const html = render({
      status: "error",
      error: "gpt-a is not available on the account in use.",
      errorAccountLabel: "Work Team",
    });
    expect(html.replace(/<!-- -->/g, "")).toContain("account in use. Account: Work Team.");
  });

  it("offers a message that was refused again", () => {
    const messages = [
      { id: "u1", role: "user" as const, text: "my long question", timestamp: T(1), streaming: false, toolCalls: [] },
    ];
    expect(render({ status: "error", error: "gpt-a is not available.", messages })).toContain("Edit and resend");
  });

  it("keeps the permission fixed while a reply waits for quota", () => {
    const html = render(
      { provider: "codex", model: "gpt-a", status: "waiting_for_quota", quotaWait: WAIT },
      [CODEX],
    );
    expect(html).toMatch(/aria-label="Permissions[^>]*disabled=""/);
    expect(html).not.toMatch(/aria-label="AI and model[^>]*disabled=""/);
  });
});

describe("ChatTimeline follow-ups", () => {
  const buttons = (html: string) =>
    [...html.matchAll(/<button[^>]*class="(ws-btn[^"]*)"[^>]*>(.*?)<\/button>/g)].map(
      (match) => [match[2]!.replace(/<[^>]+>/g, ""), match[1]!],
    );

  it("keeps global message preferences out of idle and busy composers", () => {
    for (const html of [render({ messages: [] }), render({ status: "running" })]) {
      expect(html).not.toContain("Follow-ups:");
      expect(html).not.toContain("While the agent works");
    }
  });

  it("offers Steer and Queue with the default last and highlighted while the agent works", () => {
    const html = render({ status: "running" });
    const shown = buttons(html);
    expect(shown.at(-2)?.[0]).toMatch(/^Queue (⌘↩|Ctrl\+Enter)$/);
    expect(shown.at(-2)?.[1]).toBe("ws-btn");
    expect(shown.at(-1)).toEqual([expect.stringMatching(/^Steer (↩|Enter)$/), "ws-btn primary"]);
    expect(html).toContain("■ Stop");
    expect(html).toContain("Add a follow-up for Claude");
  });

  it("follows the chosen default and send key", () => {
    const shown = buttons(
      render({
        status: "waiting_permission",
        followUpSettings: { behavior: "queue", sendKey: "modEnter" },
      }),
    );
    expect(shown.at(-2)?.[0]).toMatch(/^Steer (⌥⌘↩|Ctrl\+Alt\+Enter)$/);
    expect(shown.at(-1)?.[0]).toMatch(/^Queue (⌘↩|Ctrl\+Enter)$/);
    expect(shown.at(-1)?.[1]).toBe("ws-btn primary");
  });

  it("keeps Send for an idle chat", () => {
    const html = render();
    expect(buttons(html).at(-1)).toEqual([expect.stringMatching(/^Send (↩|Enter)$/), "ws-btn primary"]);
    expect(html).not.toContain("■ Stop");
    expect(html).not.toContain("ws-queue");
    expect(html).not.toContain("may not have reached");
  });

  it("shows the queue above the message box", () => {
    const html = render({ queue: [{ id: "q1", prompt: "Then run the tests" }], queuePaused: true });
    expect(html).toContain("Then run the tests");
    expect(html.indexOf("Then run the tests")).toBeLessThan(html.indexOf("ws-composer-box"));
    expect(html).toContain("Resume");
  });

  it("warns when a steering message may be lost", () => {
    const html = render({ status: "running", deliveryUnknown: true });
    expect(html).toContain("may not have reached the agent. It was not sent again.");
  });
});

it("explains first-send folder creation only for a private draft", () => {
  const html = render({ workspaceId: "private-s1", projectId: null, cwd: "", messages: [] });
  expect(html).toContain("Gomsoon creates a folder when you send your first message.");
  expect(render({ messages: [] })).toContain("/repo");
});

describe("question visibility", () => {
  it("keeps questions outside closed tool details after a partial reply", () => {
    const html = render({ messages: [
      {
        id: "a", role: "assistant", streaming: false, timestamp: T(1),
        text: "Q1. Proceed?\n\nQ2. Apply?",
        toolCalls: [
          { id: "1", name: "Read", summary: "file", status: "error", output: "failure details" },
          { id: "2", name: "Bash", summary: "ls", status: "running" },
        ],
      },
      { id: "u", role: "user", streaming: false, timestamp: T(2), text: "q1 A", toolCalls: [] },
    ] });
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain("1 failed");
    expect(html).toContain("failure details");
    expect(html.lastIndexOf("</details>")).toBeLessThan(html.indexOf("Q1."));
    expect(html.match(/class="ws-question"/g)).toHaveLength(2);
    expect(html.match(/data-pending-question/g)).toHaveLength(1);
  });
});

it("starts with one input row and one collapsed activity count, keeping failures visible", () => {
  const html = render({ messages: [{
    id: "a", role: "assistant", text: "", timestamp: T(1), streaming: true, attachments: [],
    toolCalls: [
      { id: "1", name: "Bash", status: "done", summary: "pwd" },
      { id: "2", name: "Bash", status: "running", summary: "build" },
      { id: "3", name: "Bash", status: "error", summary: "failed command" },
    ],
  }] });
  expect(html).toContain('rows="1"');
  expect(html).toContain("Running build");
  expect(html).toContain("3 actions");
  expect(html).toMatch(/<details class="ws-activity mode-compact is-live">/);
  expect(html).toContain("failed command");
  expect(html).toContain("1 failed");
  expect(html).not.toContain('class="ws-tool-card" open=""');
  expect(html).not.toContain("Thinking…");
});

it("keeps reporting progress after the last tool and shows the count when all tools failed", () => {
  const message = {
    id: "a", role: "assistant" as const, text: "Reply", timestamp: T(1), streaming: true, attachments: [],
    toolCalls: [{ id: "1", name: "Bash", status: "done" as const, summary: "pwd" }],
  };
  const runningHtml = render({ messages: [message] });
  expect(runningHtml).toContain("Writing…");
  expect(runningHtml).toContain("1 action");
  const failed = render({ messages: [{ ...message, streaming: false, toolCalls: [
    { id: "2", name: "Bash", status: "error", summary: "check failed" },
  ] }] });
  expect(failed).toContain("Finished with errors · Ran 1 command");
  expect(failed).toContain("check failed");
  expect(failed).toContain("1 failed");
  expect(failed).toMatch(/<details class="ws-activity mode-compact">/);
});

it("marks each message with its id, so that a search can jump to it", () => {
  expect(render().match(/data-message-id="[^"]+"/g)).toEqual(
    ["u1", "a1", "u2", "a2"].map((id) => `data-message-id="${id}"`),
  );
});

it("keeps archived history readable without a composer", () => {
  const html = render({ archivedAt: T(7), hasOlderMessages: true });
  expect(html).toContain("First question");
  expect(html).toContain("First answer");
  expect(html).toContain("ws-older");
  expect(html).not.toContain("ws-composer-wrap");
  expect(html).not.toContain("<textarea");
});

it("places one copy action after each prompt and finished response with text", () => {
  const html = render();
  expect(html.match(/aria-label="Copy (prompt|response)"/g)).toEqual([
    'aria-label="Copy prompt"',
    'aria-label="Copy response"',
    'aria-label="Copy prompt"',
  ]);
  expect(html.indexOf("First question")).toBeLessThan(html.indexOf("Copy prompt"));
  expect(html.indexOf("First answer")).toBeLessThan(html.indexOf("Copy response"));
  const message = { timestamp: T(1), toolCalls: [], interrupted: false };
  expect(render({ messages: [
    { ...message, id: "u", role: "user", text: "  ", streaming: false },
    { ...message, id: "a", role: "assistant", text: "Partial", streaming: true },
  ] })).not.toContain("ws-copy");
});

describe("rewind controls", () => {
  const user = { id: "u", text: "Earlier", timestamp: T(0), role: "user" as const, toolCalls: [], streaming: false };
  const messages = [{ ...user, rewind: "conversation" as const }];
  it("offers only full, supported user prompts in idle chats", () => {
    expect(render({ messages })).toContain("Rewind to here");
    expect(render({ messages, provider: "codex", status: "error" })).toContain("Rewind to here");
    expect(render({ messages, provider: "claude", status: "error" })).toContain("Rewind to here");
    expect(render({ messages: [{ ...user, rewind: "both" }] })).toContain("Rewind to here");
    expect(render({ messages: [user] })).not.toContain("Rewind to here");
    expect(render({ messages, status: "running" })).not.toContain("Rewind to here");
    expect(render({ messages, status: "waiting_for_quota" })).not.toContain("Rewind to here");
    expect(render({ messages: [{ ...messages[0]!, omitted: { textChars: 3, toolCalls: 0 } }] }))
      .not.toContain("Rewind to here");
  });

  it("warns about file edits only for a file checkpoint and blocks stale confirmation", () => {
    const dialog = (rewind: "conversation" | "both", stale: boolean) => renderToStaticMarkup(
      <RewindDialog message={{ ...user, rewind }} stale={stale} onCancel={vi.fn()} onConfirm={vi.fn()} />,
    );
    expect(dialog("conversation", false)).toContain("leave your files unchanged");
    expect(dialog("conversation", false)).not.toContain("Codex");
    expect(dialog("both", false)).toContain("overwrite manual edits");
    expect(dialog("both", false)).toContain("cannot undo");
    expect(dialog("both", true)).toMatch(/disabled="">Rewind chat and files/);
  });

  it("shows undo only with an active token", () => {
    const undoRewind = "88888888-9999-4111-8888-123456789012";
    expect(render({ undoRewind, messages: [] })).toContain("Undo rewind");
    expect(render({ messages })).not.toContain("Undo rewind");
  });
});

describe("runtime activity display modes, elapsed time, and docked plan", () => {
  const startedAt = "2026-04-01T10:00:00.000Z";
  const endedAt = "2026-04-01T10:00:42.000Z";
  const baseMsg = {
    id: "a-live",
    role: "assistant" as const,
    text: "Working on the fix.",
    timestamp: startedAt,
    startedAt,
    attachments: [],
    thoughts: [
      {
        id: "th-1",
        text: "Checking parser event mapping.",
        done: false,
        startedAt: "2026-04-01T10:00:00.000Z",
      },
    ],
    plan: {
      entries: [
        { content: "Extend protocol", status: "completed" as const },
        { content: "Update web timeline", status: "in_progress" as const },
        { content: "Run tests", status: "pending" as const },
      ],
    },
    toolCalls: [
      { id: "t1", name: "read_file", kind: "read" as const, status: "done" as const, summary: "src/index.ts" },
      { id: "t1b", name: "read_file", kind: "read" as const, status: "done" as const, summary: "src/index.ts" },
      { id: "t2", name: "run_command", kind: "command" as const, status: "running" as const, summary: "pnpm test" },
      { id: "t3", name: "edit_file", kind: "edit" as const, status: "error" as const, summary: "src/ui.tsx" },
    ],
  };

  it("defaults to compact single-line live status with docked plan above composer while streaming", () => {
    const html = render({ messages: [{ ...baseMsg, streaming: true }] });
    expect(html).not.toContain('class="ws-live-banner"');
    expect(html).not.toContain("Streaming…");
    expect(html).toMatch(/<details class="ws-activity mode-compact is-live">/);
    expect(html).not.toMatch(/<summary[^>]*role="status"/);
    expect(html).toContain("Running pnpm test");
    expect(html).toContain("4 actions");
    expect(html).toContain("1 failed");
    expect(html).toContain('class="ws-tool-badge kind-command"');
    expect(html).toContain('class="ws-tool-badge kind-edit"');
    expect(html).toContain('class="ws-thought-pill"');
    expect(html).not.toMatch(/<details class="ws-thought-pill" open/);
    expect(html).toContain("Thinking…");
    expect(html).toContain('class="ws-docked-plan"');
    expect(html).toContain("Plan 2/3");
    expect(html).toContain("Update web timeline");
    expect(html).not.toContain('class="ws-plan-card"');
  });

  it("renders balanced, detailed, and quota-paused states accurately", () => {
    const balanced = render({
      followUpSettings: { behavior: "steer", sendKey: "enter", activityDisplay: "balanced" },
      messages: [{ ...baseMsg, streaming: true }],
    });
    expect(balanced).toContain('class="ws-live-row"');
    expect(balanced).toMatch(/<details class="ws-activity mode-balanced">/);

    const detailed = render({
      followUpSettings: { behavior: "steer", sendKey: "enter", activityDisplay: "detailed" },
      messages: [{ ...baseMsg, streaming: true }],
    });
    expect(detailed).toContain('class="ws-stream-list"');
    expect(detailed).toContain('class="ws-turn-footer"');

    const paused = render({
      status: "waiting_for_quota",
      quotaWait: {
        waitToken: "w1",
        turnId: "turn-1",
        provider: "claude",
        targetAccountLabel: "Work",
        startedAt: T(1),
        resumeAt: T(9),
      },
      messages: [{ ...baseMsg, streaming: true }],
    });
    expect(paused).toContain("Paused · waiting for quota");
    expect(paused).not.toContain("Completed ·");
    expect(paused).toContain('class="ws-docked-plan"');
  });

  it("shows elapsed duration, deduplicated file counts, summed thought durations, and collapses completed plans", () => {
    const html = render({
      messages: [
        {
          ...baseMsg,
          streaming: false,
          endedAt,
          thoughts: [
            {
              id: "th-1",
              text: "First thought.",
              done: true,
              startedAt: "2026-04-01T10:00:00.000Z",
              endedAt: "2026-04-01T10:00:04.000Z",
            },
            {
              id: "th-2",
              text: "Second thought after tool.",
              done: true,
              startedAt: "2026-04-01T10:00:30.000Z",
              endedAt: "2026-04-01T10:00:32.000Z",
            },
          ],
          plan: {
            entries: [
              { content: "Extend protocol", status: "completed" as const },
              { content: "Update web timeline", status: "completed" as const },
            ],
          },
          toolCalls: [
            { id: "t1", name: "read_file", kind: "read", status: "done", summary: "src/index.ts" },
            { id: "t1b", name: "read_file", kind: "read", status: "done", summary: "src/index.ts" },
            { id: "t3", name: "edit_file", kind: "edit", status: "error", summary: "src/ui.tsx" },
          ],
        },
      ],
    });
    expect(html).not.toContain('class="ws-docked-plan"');
    expect(html).toContain("Worked for 42s · Read 1 file, edited 1 file");
    expect(html).toContain("1 failed");
    expect(html).toContain("Thought for 6s");
    expect(html).toMatch(/<details class="ws-plan-card">/);
    expect(html).not.toMatch(/<details[^>]* open/);

    const incompletePlan = render({
      messages: [{ ...baseMsg, streaming: false, endedAt }],
    });
    expect(incompletePlan).toMatch(/<details class="ws-plan-card" open="">/);
    expect(incompletePlan).toContain("1 / 3");
  });
});

it("shows one-time confirmation text literally without a session grant", () => {
  const permission = {
    id: "p1", sessionId: "s1", turnId: "t1", toolName: "MCP google_helper",
    status: "pending" as const, createdAt: T(5), summary: "Approval required",
  };
  const html = render({
    status: "waiting_permission",
    pendingPermissions: [{
      ...permission, confirmation: { message: "Update <sheet>", question: "Allow this change?" },
    }],
  });
  expect(html).toContain("Update &lt;sheet&gt;");
  expect(html).toContain("Allow this change?");
  expect(html).toContain("Allow once");
  expect(html).toContain("Deny");
  expect(html).not.toContain("Allow same action (session)");
  expect(render({ pendingPermissions: [permission] })).toContain("Allow same action (session)");
});
