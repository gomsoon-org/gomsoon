import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import {
  WORKSPACE_NOT_FOUND,
  type CreateWorktreeRequest,
  type TeardownDecision,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  archiveWorkspace,
  createWorkspace,
  createWorktreeWorkspace,
  fetchWorkspaceRemoval,
} from "../../api";
import { gitPlaces } from "../../sidebar/repoBlocks";
import { NewWorktreeDialog } from "./NewWorktreeDialog";
import { RemoveWorktreeDialog, type PendingRemoval } from "./RemoveWorktreeDialog";
import { failedArchive } from "./worktree-text";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The workspace's removal as it stands, or "gone" once it has been archived after all. */
const look = (workspaceId: string) =>
  fetchWorkspaceRemoval(workspaceId).catch((error: unknown) => {
    if (message(error) === WORKSPACE_NOT_FOUND) return "gone" as const;
    throw error;
  });

export function useWorktreeDialogs({
  workspaces,
  providerPicker,
  openChat,
  reload,
  notify,
  hideWhile,
}: {
  workspaces: readonly WorkspaceRecord[];
  providerPicker: ReactNode;
  /** Starts a chat in a workspace and shows it. */
  openChat: (workspaceId: string) => Promise<void>;
  reload: () => Promise<void>;
  notify: (banner: { kind: "info" | "error"; text: string }) => void;
  /** Keeps the workspace's chats off the list until the work ends. */
  hideWhile: (workspaceId: string, work: () => Promise<void>) => Promise<void>;
}) {
  const [creatingIn, setCreatingIn] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingRemoval | null>(null);
  const [removing, setRemoving] = useState(false);
  // Why a removal failed, kept with the dialog it belongs to.
  const [failure, setFailure] = useState<{ of: PendingRemoval; text: string } | null>(null);
  const previewing = useRef(new Set<string>());
  const shownNow = useRef(pending);
  shownNow.current = pending;

  const places = useMemo(() => gitPlaces(workspaces), [workspaces]);

  const show = useCallback(
    async (workspaceId: string) => {
      setCreatingIn(null);
      await reload();
      await openChat(workspaceId);
    },
    [openChat, reload],
  );

  const create = useCallback(
    async (from: string, request: CreateWorktreeRequest) => {
      const made = await createWorktreeWorkspace(from, request);
      const notes = [...made.warnings];
      if (!made.created) notes.unshift("That branch is already checked out. Its folder was opened.");
      if (notes.length > 0) notify({ kind: "info", text: notes.join(" ") });
      await show(made.workspace.id);
    },
    [notify, show],
  );

  const openFolder = useCallback(
    async (path: string) => {
      const { workspace } = await createWorkspace({ cwd: path });
      await show(workspace.id);
    },
    [show],
  );

  /** Archives at once when nothing would be lost or stopped, and asks otherwise. */
  const archive = useCallback(
    async (workspaceId: string, archiveChat?: () => Promise<void>) => {
      // A late duplicate preview would replace the dialog already being confirmed,
      // so its success callback could no longer close it.
      if (previewing.current.has(workspaceId)) return;
      previewing.current.add(workspaceId);
      const repository = places.get(workspaceId)?.git?.repository ?? "the repository";
      setFailure(null);
      try {
        const removal = await fetchWorkspaceRemoval(workspaceId);
        // Preserve the chat undo window unless this action needs the worktree warning.
        if (archiveChat && (removal.chats !== 1 || !removal.removesFolder || !removal.needsConfirmation)) {
          await archiveChat();
          return;
        }
        if (removal.needsConfirmation) {
          setPending({ workspaceId, repository, removal, changed: false });
          return;
        }
        try {
          await archiveWorkspace(workspaceId);
        } catch (error) {
          // The answer can be lost after the work was done. Otherwise it says why this failed.
          const latest = await look(workspaceId).catch(() => {
            throw error;
          });
          if (latest !== "gone") {
            if (!latest.needsConfirmation) throw error;
            const { failure: text, ...rest } = failedArchive(latest, error);
            const next = { workspaceId, repository, ...rest };
            setPending(next);
            if (text) setFailure({ of: next, text });
            return;
          }
        }
        await reload();
      } catch (error) {
        notify({ kind: "error", text: `Could not archive: ${message(error)}` });
      } finally {
        previewing.current.delete(workspaceId);
      }
    },
    [notify, places, reload],
  );

  const confirm = useCallback(
    async (shown: PendingRemoval, teardown?: TeardownDecision) => {
      setFailure(null);
      // Cleanup commands can take a minute, so the dialog shows that they run.
      if (teardown === "run") setRemoving(true);
      else setPending(null);
      // In the dialog, unless another one was opened since, and as a notice then.
      const ask = (next: PendingRemoval, text?: string) => {
        if (shownNow.current !== shown && shownNow.current !== null) {
          notify({ kind: "error", text: `Could not archive: ${text || "The folder changed. Try again."}` });
          return;
        }
        setPending(next);
        if (text) setFailure({ of: next, text });
      };
      const close = () => setPending((current) => (current === shown ? null : current));
      await hideWhile(shown.workspaceId, async () => {
        try {
          await archiveWorkspace(shown.workspaceId, shown.removal.confirmation, teardown);
          close();
          await reload();
        } catch (error) {
          const latest = await look(shown.workspaceId).catch(() => null);
          if (latest === "gone") {
            close();
            await reload();
          } else if (latest && latest.confirmation !== shown.removal.confirmation) {
            const { failure: text, ...rest } = failedArchive(latest, error);
            ask({ ...shown, ...rest }, text ?? undefined);
          } else {
            ask(shown, message(error));
          }
        } finally {
          setRemoving(false);
        }
      });
    },
    [hideWhile, notify, reload],
  );

  const dialogs = (
    <>
      <NewWorktreeDialog
        workspaceId={creatingIn}
        providerPicker={providerPicker}
        onClose={() => setCreatingIn(null)}
        onCreate={create}
        onOpenFolder={openFolder}
      />
      <RemoveWorktreeDialog
        key={pending && JSON.stringify([pending.workspaceId, pending.removal.confirmation])}
        pending={pending}
        busy={removing}
        error={failure && failure.of === pending ? failure.text : null}
        onCancel={() => {
          setPending(null);
          setFailure(null);
        }}
        onConfirm={(shown, choice) => void confirm(shown, choice)}
      />
    </>
  );

  return { places, openNewWorktree: setCreatingIn, archive, dialogs };
}
