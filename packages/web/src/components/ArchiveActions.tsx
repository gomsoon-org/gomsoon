import { useEffect, useId, useRef, useState } from "react";
import { archiveTree, previewArchiveTree, undoArchiveTree, type ArchiveTreePreview } from "../api";
import { archiveChat, previewRemoval, removeProject, restoreArchivedChat, type RemovalPreview } from "../api";
import { CloseIcon } from "../sidebar/SidebarIcons";
import { ModalDialog } from "./worktrees/ModalDialog";

type Confirmation =
  | { kind: "chat"; id: string; name: string }
  | { kind: "tree"; id: string; name: string; preview: ArchiveTreePreview }
  | { kind: "project"; ids: string[]; name: string; preview: RemovalPreview };

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function ArchiveDialog({ action, busy, close, confirm }: {
  action: Confirmation;
  busy: boolean;
  close: () => void;
  confirm: () => void;
}) {
  const description = useId();
  const tree = action.kind === "tree" ? action.preview : null;
  const project = action.kind === "project";
  const preview = project ? action.preview : null;
  return (
    <ModalDialog open role="alertdialog" busy={busy} onClose={close}
      describedBy={tree ? (tree.running ? `${description} ${description}-stop` : description) : undefined}
      title={tree ? `Archive all ${tree.chats} chats?` : project ? `Remove “${action.name}”?` : "Stop and archive?"}>
      {tree ? (
        <>
          <div id={description}>This will archive “{action.name}” and {tree.chats === 2 ? "its subagent chat" :
            `all ${tree.chats - 1} subagent chats`}.</div>
          {tree.running > 0 && <div id={`${description}-stop`}>{count(tree.running, "running task")} will stop. Undo brings the chats back but won’t restart {tree.running === 1 ? "the task" : "the tasks"}.</div>}
        </>
      ) : preview ? (
        <>
          <div>
            {preview.running ? `Stop ${count(preview.running, "running task")} and archive` : "Archive"}{" "}
            {count(preview.chats, "chat")}. Close the project’s terminals.
          </div>
          <div>{count(preview.remove, "worktree")} will be removed. {preview.keep} will stay.</div>
          <div>Your project folder and branches will stay on disk.</div>
        </>
      ) : (
        <div>This will stop the running task in “{action.name}” and archive the chat.
          Undo brings the chat back but won’t restart the task.</div>
      )}
      <div className="gm-dialog-actions gm-archive-actions">
        <button type="button" className="gm-ghost-btn" disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="gm-ghost-btn gm-delete-submit" disabled={busy} onClick={confirm}>
          {tree ? (tree.running ? "Stop and archive all" : "Archive all") : project ? "Remove project" : "Stop and archive"}
        </button>
      </div>
    </ModalDialog>
  );
}

type Archived = { id: string; group?: { token: string; chats: number } };

export function useArchiveActions(reload: () => void, title: (id: string) => string) {
  const [action, setAction] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<Archived & { until: number } | null>(null);
  const [seconds, setSeconds] = useState(10);
  const generation = useRef(0);

  useEffect(() => {
    if (!undo) return;
    const timer = window.setInterval(() => {
      const left = Math.ceil((undo.until - Date.now()) / 1000);
      if (left <= 0) setUndo(null);
      else setSeconds(left);
    }, 250);
    return () => window.clearInterval(timer);
  }, [undo]);

  function reset() {
    generation.current++;
    setAction(null);
    setUndo(null);
    setBusy(false);
    setError("");
  }

  async function run(operation: () => Promise<Confirmation | Archived | (() => void) | null>) {
    if (busy) return;
    const current = generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await operation();
      if (current !== generation.current) return;
      if (typeof next === "function") return next;
      if (next && "kind" in next) {
        setAction(next);
        return;
      }
      setAction(null);
      if (next) {
        setSeconds(10);
        setUndo({ ...next, until: Date.now() + 10_000 });
      }
      reload();
    } catch (err) {
      if (current !== generation.current) return;
      setAction(null);
      setError(err instanceof Error ? err.message : "Could not complete this action.");
      reload();
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  async function startArchive(id: string, single: () => void) {
    const fallback = await run(async () => {
      const { tree } = await previewArchiveTree(id);
      if (tree) return { kind: "tree", id, name: title(id), preview: tree };
      return single;
    });
    fallback?.();
  }

  function archive(id: string, stop = false) {
    return run(async () => {
      try {
        await archiveChat(id, stop);
      } catch (error) {
        if (!stop && error instanceof Error && "status" in error && error.status === 409 &&
            error.message === "This task is running") {
          return { kind: "chat", id, name: title(id) };
        }
        throw error;
      }
      return { id };
    });
  }

  function restore({ id, group }: Archived) {
    return run(async () => {
      if (group) await undoArchiveTree(group.token);
      else await restoreArchivedChat(id);
      setUndo(prev => prev?.id === id ? null : prev);
      return null;
    });
  }

  function preview(name: string, ids: string[]) {
    return run(async () => ({ kind: "project", name, ids, preview: await previewRemoval(ids) }));
  }

  const notice = error ? (
    <div className="gm-archive-notice" role="alert">
      <span>{error}</span>
      <button type="button" onClick={() => setError("")}>Dismiss</button>
    </div>
  ) : undo && (
    <div className="gm-archive-notice" role="status">
      <span>{undo.group ? `${undo.group.chats} chats archived` : "Chat archived"}</span>
      <button type="button" disabled={busy} onClick={() => Date.now() < undo.until && restore(undo)}>
        Undo <span aria-hidden="true">{seconds}s</span>
      </button>
      <button type="button" aria-label="Dismiss archive notification" title="Dismiss"
        onMouseDown={event => event.preventDefault()} onClick={() => setUndo(null)}>
        <CloseIcon size={16} />
      </button>
    </div>
  );

  const dialogs = action && (
    <ArchiveDialog action={action} busy={busy} close={() => setAction(null)}
      confirm={() => action.kind === "chat" ? archive(action.id, true) : run(async () => {
        if (action.kind === "tree") {
          const { undo } = await archiveTree(action.id, action.preview.token);
          return { id: action.id, group: { token: undo, chats: action.preview.chats } };
        }
        await removeProject(action.ids, action.preview.token);
        return null;
      })} />
  );
  return { startArchive, archive, restore, preview, dialogs, notice, reset, forget: (id: string) => setUndo(prev => prev?.id === id ? null : prev) };
}
