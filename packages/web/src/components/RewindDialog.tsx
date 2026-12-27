import { useLayoutEffect, useRef } from "react";
import type { ChatMessage } from "@gomsoon/protocol";
import { useBackHandler } from "../lib/back-stack";

export function RewindDialog({ message, stale, onCancel, onConfirm }: {
  message: ChatMessage;
  stale: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useBackHandler(true, onCancel);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const files = message.rewind === "both";
  return (
    <dialog className="ws-rewind" ref={dialog} onCancel={onCancel} aria-labelledby="rewind-title">
      <strong id="rewind-title">{files ? "Rewind chat and files?" : "Rewind this chat?"}</strong>
      <p className="ws-rewind-preview">
        {message.text}
        {message.attachments?.map(file => <span key={file.id}>{file.name}</span>)}
      </p>
      This message and everything after it will leave the chat. You can edit the message before sending it again.
      <p className="ws-rewind-scope">
        {files
          ? "Claude Code will restore files saved in this checkpoint. This may overwrite manual edits. You cannot undo this rewind."
          : "Codex will leave your files unchanged."}
      </p>
      {stale && <p role="alert">The chat changed. Cancel and select the message again.</p>}
      <div>
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" disabled={stale} onClick={onConfirm}>
          {files ? "Rewind chat and files" : "Rewind chat"}
        </button>
      </div>
    </dialog>
  );
}
