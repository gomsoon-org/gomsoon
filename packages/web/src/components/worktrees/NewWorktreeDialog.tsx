import { useEffect, useState, type FormEvent } from "react";
import type { CreateWorktreeRequest, WorktreeOptions } from "@gomsoon/protocol";
import { fetchWorktreeOptions } from "../../api";
import { BranchIcon } from "../../sidebar/SidebarIcons";
import { ModalDialog } from "./ModalDialog";
import { existingBranches, newWorktreeRequest, type NewWorktreeForm } from "./worktree-text";

const EMPTY: NewWorktreeForm = { mode: "new", name: "", base: "", existing: "" };

export function NewWorktreeDialog({
  workspaceId,
  providerPicker,
  onClose,
  onCreate,
  onOpenFolder,
}: {
  /** Any workspace of the repository; null while the dialog is closed. */
  workspaceId: string | null;
  providerPicker: React.ReactNode;
  onClose: () => void;
  onCreate: (workspaceId: string, request: CreateWorktreeRequest) => Promise<void>;
  onOpenFolder: (path: string) => Promise<void>;
}) {
  const [options, setOptions] = useState<WorktreeOptions | null>(null);
  const [form, setForm] = useState<NewWorktreeForm>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOptions(null);
    setForm(EMPTY);
    setBusy(false);
    setError(null);
    if (!workspaceId) return;
    let current = true;
    fetchWorktreeOptions(workspaceId).then(
      (loaded) => current && setOptions(loaded),
      (err: unknown) => current && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      current = false;
    };
  }, [workspaceId]);

  const change = (patch: Partial<NewWorktreeForm>) => setForm((prev) => ({ ...prev, ...patch }));

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const request = options && newWorktreeRequest(form, options);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!workspaceId || !request || busy) return;
    void run(() => onCreate(workspaceId, request));
  };

  const bases = options ? [...options.remote, ...options.local] : [];

  return (
    <ModalDialog
      open={workspaceId !== null}
      title={options ? `New worktree in ${options.repository}` : "New worktree"}
      onClose={onClose}
    >
      {!options && !error && <div className="gm-worktree-note">Reading branches…</div>}
      {options && (
        <form className="gm-worktree-form" onSubmit={submit}>
          <div className="ws-segmented gm-worktree-modes">
            {(["new", "existing"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={form.mode === mode}
                className={`ws-seg-tab${form.mode === mode ? " active" : ""}`}
                onClick={() => change({ mode })}
              >
                {mode === "new" ? "New branch" : "Existing branch"}
              </button>
            ))}
          </div>

          {form.mode === "new" ? (
            <>
              <label className="gm-worktree-field">
                <span>Branch name</span>
                <input
                  className="gm-input gm-mono"
                  value={form.name}
                  placeholder={`Leave empty for ${options.suggestedName}`}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => change({ name: e.target.value })}
                />
              </label>
              <label className="gm-worktree-field">
                <span>Start from</span>
                <select
                  className="gm-input gm-mono"
                  value={form.base || options.defaultBase || bases[0] || ""}
                  onChange={(e) => change({ base: e.target.value })}
                >
                  {bases.map((branch) => (
                    <option key={branch} value={branch}>
                      {branch}
                    </option>
                  ))}
                </select>
              </label>
            </>
          ) : (
            <label className="gm-worktree-field">
              <span>Branch</span>
              <select
                className="gm-input gm-mono"
                value={form.existing}
                onChange={(e) => change({ existing: e.target.value })}
              >
                <option value="">Choose a branch</option>
                {existingBranches(options).map((branch) => (
                  <option key={branch} value={branch}>
                    {branch}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="gm-worktree-note">
            A separate folder with its own branch. Your files in {options.repository} are not touched.
          </div>

          <div className="gm-worktree-actions spread">
            {providerPicker}
            <button type="submit" className="gm-primary-btn" disabled={!request || busy}>
              {busy ? "Working…" : "Create worktree"}
            </button>
          </div>
        </form>
      )}

      {error && (
        <div className="gm-worktree-error" role="alert">
          {error}
        </div>
      )}

      {options && options.worktrees.length > 0 && (
        <div className="gm-worktree-open">
          <div className="gm-worktree-note">Or open a worktree that already exists</div>
          {options.worktrees.map((worktree) => (
            <button
              key={worktree.path}
              type="button"
              className="gm-ghost-btn"
              disabled={busy}
              onClick={() => void run(() => onOpenFolder(worktree.path))}
            >
              <span className="gm-mono gm-worktree-open-branch">
                <BranchIcon />
                <span className="ws-pill-text">{worktree.branch ?? "No branch"}</span>
              </span>
              <span className="gm-worktree-open-path" title={worktree.path}>
                {/* Cut from the left, so the folder's own name stays visible. */}
                <bdi dir="ltr">{worktree.path}</bdi>
              </span>
            </button>
          ))}
        </div>
      )}
    </ModalDialog>
  );
}
