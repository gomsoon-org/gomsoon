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
  mode: string;
  model?: string | null;
  reasoningEffort?: string | null;
  attachmentIds?: string[];
}

/**
 * A send can fail after the daemon already accepted it, for example when a phone loses its
 * connection. Retrying the same input reuses its request ID, so the prompt does not run twice.
 */
export class FailedSends {
  private readonly bySession = new Map<string, { key: string; prompt: string; id: string }>();

  requestId(sessionId: string, input: TurnInput): string {
    const failed = this.bySession.get(sessionId);
    return failed?.key === JSON.stringify(input) ? failed.id : newRequestId();
  }

  failed(sessionId: string, input: TurnInput, id: string): void {
    this.bySession.set(sessionId, { key: JSON.stringify(input), prompt: input.prompt, id });
  }

  succeeded(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  /** Returns the prompt of a failed send that turns out to be in the transcript after all. */
  takeRecorded(session: ChatSessionState): string | null {
    const failed = this.bySession.get(session.sessionId);
    if (!failed || !session.messages.some((m) => m.id === `msg-${failed.id}`)) return null;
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
  return draft !== undefined && renderPrompt(draft, provider).trim() === prompt ? { ...drafts, [sessionId]: "" } : drafts;
}
