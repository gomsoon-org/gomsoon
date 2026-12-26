import { useState } from "react";
import { readable } from "./SetupCard";
import type { TeardownDecision, WorkspaceRemoval } from "@gomsoon/protocol";
import { ModalDialog } from "./ModalDialog";
import { removalText } from "./worktree-text";

export interface PendingRemoval {
  workspaceId: string;
  repository: string;
  removal: WorkspaceRemoval;
  /** The last try found something other than what had been shown. */
  changed: boolean;
}

export function RemoveWorktreeDialog({
  pending,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  pending: PendingRemoval | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (pending: PendingRemoval, choice?: TeardownDecision) => void;
}) {
  const [choice, choose] = useState<TeardownDecision | "keep">();
  const cleanup = pending?.removal.teardown;
  const text = pending && removalText(pending.removal, pending.repository);
  return (
    <ModalDialog
      open={pending !== null}
      title={text?.title ?? ""}
      role="alertdialog"
      busy={busy}
      onClose={onCancel}
    >
      {pending && text && (
        <>
          {pending.changed && (
            <div className="gm-worktree-error" role="alert">
              This changed while you were looking. Check again.
            </div>
          )}
          {cleanup?.error && <div className="gm-worktree-error" role="alert">{cleanup.error}</div>}
          {cleanup && cleanup.commands.length > 0 && (
            <div className="gm-cleanup">
              <strong>{cleanup.error ? "Cleanup commands" : "Before deletion"} · gomsoon.json</strong>
              {cleanup.commands.map((command, index) => (
                <pre className="gm-mono" tabIndex={0} key={index} aria-label={`Cleanup command ${index + 1}`}>{readable(command)}</pre>
              ))}
              {!cleanup.error && <div className="gm-worktree-note">
                Scroll to read long commands. Running them lets agents run this list when deleting
                other worktrees of this repository.
              </div>}
            </div>
          )}
          <div className="gm-worktree-note">{text.lead}</div>
          {text.risks.map((risk) => (
            <div key={risk.title} className="gm-worktree-risk">
              <strong>{risk.title}</strong>
              {risk.lines.length > 0 && (
                <ul className="gm-mono">
                  {risk.lines.map((line, index) => (
                    <li key={`${index}:${line}`}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          {text.footer && <div className="gm-worktree-note">{text.footer}</div>}
          {error && error !== cleanup?.error && (
            <div className="gm-worktree-error" role="alert">
              {error}
            </div>
          )}
          {cleanup && (
            <fieldset className="gm-cleanup-options" disabled={busy}>
              <legend>{cleanup.error ? "What should happen next?" : "Cleanup before deletion"}</legend>
              <label>
                <input
                  type="radio"
                  name="cleanup"
                  checked={choice === (cleanup.error ? "keep" : "run")}
                  onChange={() => choose(cleanup.error ? "keep" : "run")}
                />
                {cleanup.error ? "Keep folder" : "Run cleanup, then delete"}
              </label>
              <label>
                <input type="radio" name="cleanup" checked={choice === "skip"} onChange={() => choose("skip")} />
                {cleanup.error && cleanup.commands.length ? "Delete without retrying" : "Delete without cleanup"}
              </label>
            </fieldset>
          )}
          <div className="gm-worktree-actions">
            <button type="button" className="gm-ghost-btn" autoFocus disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className={choice === "keep" ? "ws-btn" : "ws-btn danger"}
              disabled={busy || (!!cleanup && !choice)}
              onClick={() => choice === "keep" ? onCancel() : onConfirm(pending, choice)}
            >
              {busy ? "Working…" : cleanup ? "Continue" : text.action}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
