import type { ChatSessionState } from "@gomsoon/protocol";

/** `onEdit` is null where the message cannot be sent again as it was. */
export function InterruptedNotice({ onEdit }: { onEdit: (() => void) | null }) {
  return (
    <div className="ws-interrupted" role="note">
      <span className="ws-interrupted-mark" aria-hidden="true" />
      <p>
        <strong>Interrupted.</strong> Gomsoon stopped before this reply was finished.
      </p>
      {onEdit && (
        <button type="button" className="ws-btn" onClick={onEdit}>
          Edit and resend
        </button>
      )}
    </div>
  );
}

/** What the person wrote for the reply that ends the chat, or null if this device lacks some of it. */
export function lastPrompt(session: Pick<ChatSessionState, "messages">): string | null {
  const sent = session.messages.findLast((m) => m.role === "user");
  return sent && !sent.omitted && sent.text.trim() ? sent.text : null;
}

/** Puts a sent message back into the box, after anything that is being written there. */
export function draftWithPrompt(draft: string, prompt: string): string {
  const written = draft.trimEnd();
  if (!written) return prompt;
  return written.endsWith(prompt.trimEnd()) ? draft : `${written}\n\n${prompt}`;
}
