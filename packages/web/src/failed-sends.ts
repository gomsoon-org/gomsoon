import { afterSend, normalizeSheet } from "./lib/sheet-draft";
import { withoutSentReplies } from "./components/passage-replies";
import { type PromptDraft, renderPrompt } from "./components/prompt-choices";
import type { ChatSessionState } from "@gomsoon/protocol";

// crypto.randomUUID is missing on plain-HTTP pages; getRandomValues is not.
export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export interface TurnInput {
  prompt: string;
  provider?: string;
  mode?: string;
  behavior?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  attachmentIds?: string[];
}

/**
 * A send can fail after the daemon already accepted it, for example when a phone loses its
 * connection. Retrying the same input reuses its request ID, so the prompt does not run twice.
 */
export class FailedSends {
  /** Sending the same message another way is still the same message. */
  private static key({ behavior: _, ...input }: TurnInput): string {
    return JSON.stringify(input);
  }

  private readonly bySession = new Map<string, { key: string; prompt: string; id: string }>();

  requestId(sessionId: string, input: TurnInput): string {
    const failed = this.bySession.get(sessionId);
    return failed?.key === FailedSends.key(input) ? failed.id : newRequestId();
  }

  failed(sessionId: string, input: TurnInput, id: string): void {
    this.bySession.set(sessionId, { key: FailedSends.key(input), prompt: input.prompt, id });
  }

  succeeded(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  /** Returns the prompt of a failed send that turns out to have arrived after all. */
  takeRecorded(session: ChatSessionState): string | null {
    const failed = this.bySession.get(session.sessionId);
    if (!failed) return null;
    const arrived =
      session.messages.some((m) => m.id === `msg-${failed.id}`) ||
      // A follow-up waits in the queue, or has left it as part of another message.
      session.queue?.some((item) => item.id === failed.id) ||
      session.followUpReceipts?.includes(failed.id);
    if (!arrived) return null;
    this.bySession.delete(session.sessionId);
    return failed.prompt;
  }
}

/** The message boxes after a send: what was typed while it was on its way stays. */
export function withoutSentDraft(
  drafts: Record<string, PromptDraft>,
  sessionId: string,
  prompt: string,
  provider: ChatSessionState["provider"] = "claude",
): Record<string, PromptDraft> {
  const draft = drafts[sessionId];
  if (draft === undefined) return drafts;
  const left = renderPrompt(normalizeSheet(draft), provider).trim() === prompt ? afterSend(draft) : withoutSentReplies(draft, prompt);
  return left === draft ? drafts : { ...drafts, [sessionId]: left };
}
