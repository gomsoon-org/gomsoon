import type { WorkspaceRemoval } from "@gomsoon/protocol";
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
  onConfirm: (pending: PendingRemoval) => void;
}) {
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
          {error && (
            <div className="gm-worktree-error" role="alert">
              {error}
            </div>
          )}
          <div className="gm-worktree-actions">
            <button type="button" className="gm-ghost-btn" autoFocus disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="ws-btn danger"
              disabled={busy}
              onClick={() => onConfirm(pending)}
            >
              {busy ? "Working…" : text.action}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
