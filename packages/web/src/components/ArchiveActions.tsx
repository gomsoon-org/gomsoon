import { useCallback, useEffect, useId, useRef, useState } from "react";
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

type UndoEntry = Archived & { name: string; until: number };

function UndoRow({ entry, dismiss, restore }: {
  entry: UndoEntry;
  dismiss: (entry: UndoEntry) => void;
  restore: (entry: UndoEntry) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [seconds, setSeconds] = useState(10);
  useEffect(() => {
    const tick = () => {
      const left = Math.ceil((entry.until - Date.now()) / 1000);
      if (left <= 0) dismiss(entry);
      else setSeconds(left);
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [entry, dismiss]);

  return (
    <div className="gm-archive-notice" role="status">
      <span>{entry.group ? `${entry.group.chats} chats archived` : "Chat archived"} · {entry.name}</span>
      <button type="button" disabled={pending} aria-label={`Undo archive of ${entry.name}`}
        onClick={() => {
          if (Date.now() >= entry.until) return;
          setPending(true);
          void restore(entry).finally(() => setPending(false));
        }}>
        Undo <span aria-hidden="true">{seconds}s</span>
      </button>
      <button type="button" aria-label={`Dismiss archive notification for ${entry.name}`} title="Dismiss"
        onMouseDown={event => event.preventDefault()} onClick={() => dismiss(entry)}>
        <CloseIcon size={16} />
      </button>
    </div>
  );
}

type Outcome = Confirmation | Archived | "handled" | null;

export function useArchiveActions({ reload, title, family }: {
  reload: () => void | Promise<void>;
  title: (id: string) => string;
  /** The chat and all chats below it. */
  family: (id: string) => string[];
}) {
  const [action, setAction] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [undos, setUndos] = useState<UndoEntry[]>([]);
  const dismiss = useCallback((entry: UndoEntry) => {
    setUndos(prev => prev.filter(item => item !== entry));
  }, []);
  const forget = (id: string) => setUndos(prev => prev.filter(item => item.id !== id));
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const generation = useRef(0);
  const asking = useRef(action);
  asking.current = action;

  function reset() {
    generation.current++;
    setAction(null);
    setUndos([]);
    setBusy(false);
    setError("");
    setLeaving(new Set());
  }

  async function run(operation: () => Promise<Confirmation | null>) {
    if (busy) return;
    const current = generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await operation();
      if (current !== generation.current) return;
      setAction(next);
      if (!next) void reload();
    } catch (err) {
      if (current !== generation.current) return;
      setAction(null);
      setError(err instanceof Error ? err.message : "Could not complete this action.");
      void reload();
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  /** Takes the chats off the list at once. They are back when it fails or has to ask first. */
  async function leave(ids: string[], operation: () => Promise<Outcome>) {
    const current = generation.current;
    setLeaving(prev => new Set([...prev, ...ids]));
    try {
      const next = await operation();
      if (current !== generation.current || next === "handled") return;
      if (next && "kind" in next) {
        // Never swap the question under the user's pointer.
        if (asking.current) setError(`“${next.name}” is still running. Archive it again to stop it.`);
        else setAction(next);
        return;
      }
      if (next) {
        const entry = { ...next, name: title(next.id), until: Date.now() + 10_000 };
        setUndos(prev => [entry, ...prev.filter(item => item.id !== entry.id)]);
      }
      await reload();
    } catch (err) {
      if (current !== generation.current) return;
      setError(err instanceof Error ? err.message : "Could not complete this action.");
      void reload();
    } finally {
      if (current === generation.current) {
        setLeaving(prev => new Set([...prev].filter(id => !ids.includes(id))));
      }
    }
  }

  /** `instant` when nothing suggests that the user has to be asked first. */
  function startArchive(id: string, single: () => Promise<void>, instant: boolean) {
    setError("");
    return leave(instant ? [id] : [], async () => {
      const { tree } = await previewArchiveTree(id);
      if (tree) return { kind: "tree", id, name: title(id), preview: tree };
      await single();
      return "handled";
    });
  }

  function archive(id: string, stop = false, instant = true) {
    return leave(instant ? [id] : [], async () => {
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

  function confirm(shown: Confirmation) {
    if (shown.kind === "project") {
      return run(async () => {
        await removeProject(shown.ids, shown.preview.token);
        return null;
      });
    }
    setAction(null);
    setError("");
    asking.current = null;
    if (shown.kind === "chat") return archive(shown.id, true);
    const { token, chats } = shown.preview;
    return leave(family(shown.id), async () => {
      const { undo } = await archiveTree(shown.id, token);
      return { id: shown.id, group: { token: undo, chats } };
    });
  }

  async function restore(entry: UndoEntry) {
    const current = generation.current;
    setError("");
    try {
      if (entry.group) await undoArchiveTree(entry.group.token);
      else await restoreArchivedChat(entry.id);
      if (current !== generation.current) return;
      dismiss(entry);
    } catch (err) {
      if (current !== generation.current) return;
      setError(err instanceof Error ? err.message : "Could not restore this chat.");
    }
    void reload();
  }

  function preview(name: string, ids: string[]) {
    return run(async () => ({ kind: "project", name, ids, preview: await previewRemoval(ids) }));
  }

  const notice = error || undos.length ? (
    <div className="gm-archive-notices">
      {error && (
        <div className="gm-archive-notice" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
      {undos.map(entry => (
        <UndoRow key={entry.id} entry={entry} dismiss={dismiss} restore={restore} />
      ))}
    </div>
  ) : null;

  const dialogs = action && (
    <ArchiveDialog action={action} busy={busy} close={() => setAction(null)}
      confirm={() => void confirm(action)} />
  );
  return { startArchive, archive, leave, leaving, restore, preview, dialogs, notice, reset, forget };
}
