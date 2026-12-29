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
}: {
  workspaces: readonly WorkspaceRecord[];
  providerPicker: ReactNode;
  /** Starts a chat in a workspace and shows it. */
  openChat: (workspaceId: string) => Promise<void>;
  reload: () => Promise<void>;
  notify: (banner: { kind: "info" | "error"; text: string }) => void;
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
      setRemoving(true);
      setFailure(null);
      // Only the dialog that was answered changes, not one opened since.
      const replace = (next: PendingRemoval | null) =>
        setPending((current) => (current === shown ? next : current));
      // In the dialog while it is the one that was answered, and as a notice otherwise.
      const report = (text: string, of = shown) => {
        if (shownNow.current === shown) setFailure({ of, text });
        else notify({ kind: "error", text: `Could not archive: ${text}` });
      };
      try {
        await archiveWorkspace(shown.workspaceId, shown.removal.confirmation, teardown);
        replace(null);
        await reload();
      } catch (error) {
        const latest = await look(shown.workspaceId).catch(() => null);
        if (latest === "gone") {
          replace(null);
          await reload();
        } else if (latest && latest.confirmation !== shown.removal.confirmation) {
          const { failure: text, ...rest } = failedArchive(latest, error);
          const next = { ...shown, ...rest };
          if (text) report(text, next);
          replace(next);
        } else {
          report(message(error));
        }
      } finally {
        setRemoving(false);
      }
    },
    [notify, reload],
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
