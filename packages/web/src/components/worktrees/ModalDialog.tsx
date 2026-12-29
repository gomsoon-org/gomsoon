import { useEffect, useRef, type ReactNode } from "react";
import { useBackHandler } from "../../lib/back-stack";

export function ModalDialog({
  open,
  title,
  role,
  describedBy,
  busy,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  role?: "alertdialog";
  describedBy?: string | undefined;
  /** Something is under way that closing would not stop. */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  // Android's back button closes it too, and does nothing while something is under way.
  useBackHandler(open, () => {
    if (!busy) onClose();
  });

  return (
    <dialog
      ref={ref}
      className="gm-dialog"
      role={role}
      aria-label={title}
      aria-describedby={describedBy}
      // A second Escape closes a dialog whatever `cancel` says, so the key is stopped too.
      onKeyDown={(event) => busy && event.key === "Escape" && event.preventDefault()}
      onCancel={(event) => busy && event.preventDefault()}
      // And if the browser closed it all the same, it comes back; closing it from here does not.
      onClose={() => (open && busy ? ref.current?.showModal() : onClose())}
    >
      {open && (
        <div className="gm-dialog-card gm-worktree-card">
          <div className="gm-dialog-header">
            <h2 className="gm-worktree-title">{title}</h2>
            <button type="button" className="gm-ghost-btn" disabled={busy} onClick={onClose}>
              Close
            </button>
          </div>
          <div className="gm-dialog-body">{children}</div>
        </div>
      )}
    </dialog>
  );
}
