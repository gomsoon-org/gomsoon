import { useMemo, useState } from "react";
import type { GitDiffScope, WorkspaceDiffResponse } from "@gomsoon/protocol";
import { parseUnifiedDiffLines } from "../lib/diff-parser";

export interface DiffViewerProps {
  diff: WorkspaceDiffResponse | null;
  scope: GitDiffScope;
  loading: boolean;
  error: string | null;
  onScopeChange: (scope: GitDiffScope) => void;
  onRefresh: () => void;
}

export function DiffViewer({
  diff,
  scope,
  loading,
  error,
  onScopeChange,
  onRefresh,
}: DiffViewerProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");

  const filteredFiles = useMemo(() => {
    if (!diff) return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return diff.files;
    return diff.files.filter((f) => f.path.toLowerCase().includes(q));
  }, [diff, filterQuery]);

  const activeFile = useMemo(() => {
    if (selectedPath) {
      const match = filteredFiles.find((f) => f.path === selectedPath);
      if (match) return match;
    }
    return filteredFiles[0] ?? null;
  }, [filteredFiles, selectedPath]);

  const parsedLines = useMemo(
    () => (activeFile && !activeFile.binary ? parseUnifiedDiffLines(activeFile.patch) : []),
    [activeFile],
  );

  return (
    <div className="ws-diff-pane" aria-label="Workspace Git diff viewer">
      <div className="ws-diff-toolbar">
        <div className="ws-diff-summary">
          <strong>Changes ({diff?.files.length ?? 0})</strong>
          {diff && diff.isGitRepo && (
            <>
              <span className="gm-mono ws-diff-totals">
                <span className="ws-stat-add">+{diff.totalAdditions}</span>{" "}
                <span className="ws-stat-del">-{diff.totalDeletions}</span>
              </span>
              {scope === "branch" && (
                <span className="gm-mono ws-diff-base">
                  {diff.baseRef ? `vs ${diff.baseRef}` : "no base branch"}
                </span>
              )}
            </>
          )}
        </div>

        <div className="ws-diff-controls">
          <div className="ws-segmented" role="group" aria-label="Git diff comparison scope">
            <button
              type="button"
              className={`ws-seg-tab${scope === "uncommitted" ? " active" : ""}`}
              aria-pressed={scope === "uncommitted"}
              onClick={() => onScopeChange("uncommitted")}
            >
              Uncommitted
            </button>
            <button
              type="button"
              className={`ws-seg-tab${scope === "branch" ? " active" : ""}`}
              aria-pressed={scope === "branch"}
              onClick={() => onScopeChange("branch")}
            >
              Branch
            </button>
          </div>
          <button
            type="button"
            className="ws-btn"
            onClick={onRefresh}
            disabled={loading}
            aria-label="Refresh git diff"
          >
            {loading ? "…" : "Refresh"}
          </button>
        </div>
      </div>

      {error && (
        <div className="gm-banner error" role="alert" style={{ margin: 10 }}>
          <span>Diff error: {error}</span>
        </div>
      )}

      {!loading && diff && !diff.isGitRepo ? (
        <div className="ws-pane-empty">
          <strong>Not a Git repository</strong>
          <p>Initialize git in this workspace to inspect file diffs here.</p>
        </div>
      ) : !loading && diff && diff.files.length === 0 ? (
        <div className="ws-pane-empty">
          <strong>
            {scope === "branch"
              ? diff.baseRef
                ? `No branch changes vs ${diff.baseRef}`
                : "No base branch found"
              : "Working tree clean"}
          </strong>
          <p>
            {scope === "branch"
              ? diff.baseRef
                ? `HEAD and working tree match ${diff.baseRef}.`
                : "No main/master/origin HEAD branch was detected; showing changes vs HEAD."
              : "No modified or untracked files right now."}
          </p>
        </div>
      ) : diff ? (
        <>
          {diff.truncated && (
            <div className="ws-diff-notice" role="note">
              Diff output capped for responsiveness; showing partial patches.
            </div>
          )}

          {(diff.files.length > 5 || filterQuery.length > 0) && (
            <div className="ws-diff-filter-row">
              <input
                type="search"
                className="gm-input"
                aria-label="Filter changed files"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                placeholder="Filter changed files…"
              />
            </div>
          )}

          <div className="ws-diff-files" role="listbox" aria-label="Changed files">
            {filteredFiles.map((file) => {
              const isSelected = activeFile?.path === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`ws-diff-file-btn${isSelected ? " active" : ""}`}
                  onClick={() => setSelectedPath(file.path)}
                  title={file.path}
                >
                  <span className="ws-diff-file-left">
                    <span className={`ws-diff-status ${file.status}`}>
                      {file.status[0]!.toUpperCase()}
                    </span>
                    <span className="gm-mono ws-diff-file-name">{file.path}</span>
                  </span>
                  <span className="gm-mono ws-diff-file-stat">
                    {file.binary ? (
                      <span>bin</span>
                    ) : (
                      <>
                        <span className="ws-stat-add">+{file.additions}</span>{" "}
                        <span className="ws-stat-del">-{file.deletions}</span>
                      </>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          {activeFile && (
            <div className="ws-diff-code gm-mono" aria-label={`Patch for ${activeFile.path}`}>
              <div className="ws-diff-code-head">
                <span>
                  {activeFile.oldPath ? `${activeFile.oldPath} → ` : ""}
                  {activeFile.path}
                </span>
                <span>
                  {activeFile.status}
                  {activeFile.truncated ? " · truncated" : ""}
                </span>
              </div>

              {activeFile.binary ? (
                <div className="ws-diff-binary">{activeFile.patch}</div>
              ) : (
                parsedLines.map((line, idx) => (
                  <div key={idx} className={`ws-diff-line ${line.kind}`}>
                    <span className="ws-diff-ln">{line.oldLine ?? ""}</span>
                    <span className="ws-diff-ln">{line.newLine ?? ""}</span>
                    <span className="ws-diff-text">{line.text}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </>
      ) : (
        <div className="ws-pane-empty" role="status">
          Loading workspace diff…
        </div>
      )}
    </div>
  );
}
