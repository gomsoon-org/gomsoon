import { useEffect, useRef, useState } from "react";
import { ModalDialog } from "./worktrees/ModalDialog";

interface Props {
  title: string;
  running?: boolean;
  folder: string | null;
  onClose: () => void;
  onConfirm: (trash: boolean) => Promise<void>;
}

export function DeleteChatDialog({ title, folder, running, onClose, onConfirm }: Props) {
  const [trash, setTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = useRef<HTMLButtonElement>(null);
  // showModal initially focuses the header's Close button.
  useEffect(() => { submit.current?.focus(); }, []);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm(!!folder && trash);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete this chat.");
      setBusy(false);
    }
  }

  return (
    <ModalDialog open title="Delete chat?" role="alertdialog" busy={busy} onClose={onClose}>
      {folder && (
        <fieldset className="gm-delete-folder" disabled={busy}>
          <legend>Original folder</legend>
          <div className="gm-mono">{folder}</div>
          <label>
            <input type="radio" name="folder" checked={!trash} onChange={() => setTrash(false)} />
            Keep this folder
          </label>
          <label>
            <input type="radio" name="folder" checked={trash} onChange={() => setTrash(true)} />
            Move this folder to Trash
          </label>
        </fieldset>
      )}
      <div className="gm-delete-warning">
        {running && "The current task will stop. "}
        “{title}” will be permanently deleted from Gomsoon. You can’t undo this.
      </div>
      <div role="status" className={trash ? "gm-delete-summary trash" : "gm-delete-summary"}>
        {trash
          ? "The original folder will move to Trash. Project files will stay."
          : "Only the chat will be deleted. All files will stay."}
      </div>
      {error && <div role="alert">{error}</div>}
      <div className="gm-dialog-actions">
        <button type="button" className="gm-ghost-btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" ref={submit} className="gm-ghost-btn gm-delete-submit" disabled={busy} onClick={confirm}>
          {busy ? "Deleting…" : "Delete chat"}
        </button>
      </div>
    </ModalDialog>
  );
}
