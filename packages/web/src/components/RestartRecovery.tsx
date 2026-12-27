import { useState } from "react";
import type { ChatSessionState, WorkspaceRecord } from "@gomsoon/protocol";
import { resumeInterruptedChat } from "../api";
import { ModalDialog } from "./worktrees/ModalDialog";

export function RestartRecovery({ sessions, workspaces, close }: {
  sessions: ChatSessionState[];
  close: () => void;
  workspaces: WorkspaceRecord[];
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const groups = new Map<string | null, ChatSessionState[]>();
  const ids: string[] = [];
  for (const chat of sessions) {
    const key = chat.projectId === undefined ? chat.workspaceId : chat.projectId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(chat);
    ids.push(chat.sessionId);
  }
  const chosen = ids.filter(id => selected.includes(id));
  async function resume() {
    setBusy(true);
    const results = await Promise.allSettled(chosen.map(resumeInterruptedChat));
    const failed = chosen.filter((_, index) => results[index]?.status === "rejected");
    setError(failed.length > 0);
    setSelected(failed);
    if (!failed.length) close();
    setBusy(false);
  }
  return (
    <ModalDialog open title="Resume interrupted chats?" busy={busy} onClose={close}>
      <p>Choose which chats to continue. Reopen this list from Chats to resume in the sidebar.</p>
      <div><button className="gm-ghost-btn" disabled={busy}
        onClick={() => setSelected(chosen.length === ids.length ? [] : ids)}>
        {chosen.length === ids.length ? "Clear all" : "Select all"}
      </button> {chosen.length} of {ids.length} selected</div>
      {Array.from(groups, ([key, chats]) => (
        <fieldset className="gm-recovery-group" key={key ?? "recents"} disabled={busy}>
          <legend>{key === null ? "Recents" : workspaces.find(w => w.id === key)?.name ?? key}</legend>
          {chats.map(({ sessionId, title, provider }) => (
            <label key={sessionId}>
              <input type="checkbox" checked={chosen.includes(sessionId)}
                onChange={e => setSelected(e.target.checked
                  ? [...chosen, sessionId] : chosen.filter(id => id !== sessionId))} />
              <span>{title}<small>{provider}</small></span>
            </label>
          ))}
        </fieldset>
      ))}
      {error && <p role="alert">Some chats could not resume. Check your selection and try again.</p>}
      <div className="gm-dialog-actions">
        <button className="gm-ghost-btn" disabled={busy} onClick={close}>Later</button>
        <button className="gm-recovery-submit" disabled={busy || !chosen.length} onClick={resume}>
          Resume {chosen.length} {chosen.length === 1 ? "chat" : "chats"}
        </button>
      </div>
    </ModalDialog>
  );
}
