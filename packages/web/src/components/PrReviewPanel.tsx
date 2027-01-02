import type {
  PullRequestCheck,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  WorkspacePullRequestResponse,
} from "@gomsoon/protocol";
import "./pr-review-panel.css";

export interface PrReviewPanelProps {
  data: WorkspacePullRequestResponse | null;
  branchFallback?: string | null;
  loading: boolean;
  mobile?: boolean;
  onRefresh: () => void;
  onQuote: (quote: string) => void;
}

export function formatPrCheckQuote(prNumber: number, check: PullRequestCheck): string {
  const lines = [`[PR #${prNumber}] CI failed: ${check.name}`];
  if (check.summary) lines.push(check.summary);
  if (check.detailsUrl) lines.push(check.detailsUrl);
  return lines.join("\n");
}

export function formatPrThreadQuote(prNumber: number, thread: PullRequestReviewThread): string {
  const first = thread.comments[0];
  const loc = `${thread.path}${thread.line !== null ? `:${thread.line}` : ""}`;
  const author = first ? ` (@${first.author})` : "";
  const lines = [`[PR #${prNumber}] ${loc}${author}`];
  if (thread.codeSnippet) {
    lines.push(`\`${thread.codeSnippet}\``);
  }
  if (first) {
    lines.push(first.body);
  }
  for (const reply of thread.comments.slice(1)) {
    lines.push(`@${reply.author}: ${reply.body}`);
  }
  return lines.join("\n");
}

function shortPath(path: string): string {
  const parts = path.split("/");
  return parts.length > 2 ? parts.slice(-2).join("/") : path;
}

function formatShortTime(iso: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function decisionPill(decision: PullRequestReviewDecision | null): { label: string; className: string } | null {
  if (decision === "APPROVED") return { label: "Approved", className: "prp-pill is-approved" };
  if (decision === "CHANGES_REQUESTED") return { label: "Changes requested", className: "prp-pill is-changes" };
  if (decision === "REVIEW_REQUIRED") return { label: "Review required", className: "prp-pill is-neutral" };
  return null;
}

function emptyCopy(
  status: WorkspacePullRequestResponse["status"] | null,
  branch: string | null,
): { title: string; body: string; showRetry: boolean } {
  switch (status) {
    case "no_github_remote":
      return {
        title: "No GitHub remote",
        body: "This repository has no GitHub remote configured.",
        showRetry: false,
      };
    case "gh_not_installed":
      return {
        title: "GitHub CLI not found",
        body: "Install the GitHub CLI (gh) on this host and sign in to view pull requests.",
        showRetry: true,
      };
    case "gh_not_authenticated":
      return {
        title: "GitHub CLI not signed in",
        body: "Run gh auth login on this host, then refresh to load pull requests.",
        showRetry: true,
      };
    case "not_git_repo":
      return {
        title: "Not a Git repository",
        body: "Pull requests are available when working inside a Git repository.",
        showRetry: false,
      };
    case "unavailable":
      return {
        title: "Pull request unavailable",
        body: "Could not reach GitHub right now. Try refreshing in a moment.",
        showRetry: true,
      };
    case "no_pr":
    default:
      return {
        title: "No open pull request",
        body: branch
          ? `No open GitHub PR was found for ${branch}. Open a PR on GitHub and click Refresh.`
          : "No open GitHub PR was found for the current branch. Open a PR on GitHub and click Refresh.",
        showRetry: true,
      };
  }
}

export function PrReviewPanel({
  data,
  branchFallback = null,
  loading,
  mobile = false,
  onRefresh,
  onQuote,
}: PrReviewPanelProps) {
  const branch = data?.branch ?? branchFallback ?? null;
  const pr = data?.status === "open" ? data.pr : null;

  if (!pr) {
    const empty = emptyCopy(data?.status ?? null, branch);
    return (
      <aside className="prp-panel" aria-label="Pull Request Review">
        <div className="prp-header">
          <div className="prp-header-top">
            <div className="prp-title-wrap">
              <div className="prp-title-row">Pull Request</div>
              {branch && <div className="prp-meta-row gm-mono">{branch}</div>}
            </div>
            <div className="prp-actions">
              <button type="button" className="prp-btn" disabled={loading} onClick={onRefresh}>
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </div>
        </div>
        <div className="prp-empty">
          {loading && !data ? (
            <>
              <strong>Checking pull request…</strong>
              <p>Looking up an open GitHub PR for this branch.</p>
            </>
          ) : (
            <>
              <strong>{empty.title}</strong>
              <p>{empty.body}</p>
              {empty.showRetry && (
                <button type="button" className="prp-btn" disabled={loading} onClick={onRefresh}>
                  Check again
                </button>
              )}
            </>
          )}
        </div>
      </aside>
    );
  }

  const failingChecks = pr.checks.filter((c) => c.state === "fail");
  const otherChecks = pr.checks.filter((c) => c.state !== "fail");
  const reviewPill = decisionPill(pr.reviewDecision);

  return (
    <aside className="prp-panel" aria-label="Pull Request Review">
      <div className="prp-header">
        <div className="prp-header-top">
          <div className="prp-title-wrap">
            <div className="prp-title-row">
              <span className="prp-num gm-mono">#{pr.number}</span>
              <span>{pr.title}</span>
            </div>
            <div className="prp-meta-row">
              <span className={`prp-pill ${pr.isDraft ? "is-draft" : "is-open"}`}>
                {pr.isDraft ? "Draft" : "Open"}
              </span>
              {reviewPill && <span className={reviewPill.className}>{reviewPill.label}</span>}
              {!mobile && (
                <span className="gm-mono">
                  {pr.headRefName} → {pr.baseRefName}
                </span>
              )}
            </div>
          </div>
          <div className="prp-actions">
            <button type="button" className="prp-btn" disabled={loading} onClick={onRefresh}>
              {loading ? "Refreshing…" : "Refresh"}
            </button>
            <a
              className="prp-btn"
              href={pr.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </div>

      <div className="prp-scroll">
        {failingChecks.length > 0 && (
          <>
            <div className="prp-section-label">
              <span>Failing checks ({failingChecks.length})</span>
            </div>
            {failingChecks.map((chk) => (
              <div key={chk.id} className="prp-check-row is-fail">
                <div className="prp-check-main">
                  <span className="prp-dot fail" aria-hidden="true" />
                  <div>
                    <div className="prp-check-name">
                      {chk.detailsUrl ? (
                        <a
                          className="prp-check-link"
                          href={chk.detailsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {chk.name}
                        </a>
                      ) : (
                        chk.name
                      )}
                    </div>
                    {chk.summary && <div className="prp-check-sub">{chk.summary}</div>}
                  </div>
                </div>
                <button
                  type="button"
                  className="prp-quote-btn"
                  onClick={() => onQuote(formatPrCheckQuote(pr.number, chk))}
                >
                  Quote
                </button>
              </div>
            ))}
          </>
        )}

        {otherChecks.length > 0 && (
          <details className="prp-details">
            <summary>
              <span>
                {failingChecks.length > 0
                  ? `Other checks (${otherChecks.length} passing / pending)`
                  : `Checks (${otherChecks.length})`}
              </span>
              <span aria-hidden="true">▾</span>
            </summary>
            <div className="prp-details-body">
              {otherChecks.map((chk) => (
                <div key={chk.id} className="prp-check-row is-inline">
                  <div className="prp-check-main">
                    <span className={`prp-dot ${chk.state}`} aria-hidden="true" />
                    <div>
                      <div className="prp-check-name">
                        {chk.detailsUrl ? (
                          <a
                            className="prp-check-link"
                            href={chk.detailsUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {chk.name}
                          </a>
                        ) : (
                          chk.name
                        )}
                      </div>
                      {chk.summary && <div className="prp-check-sub">{chk.summary}</div>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}

        <div className="prp-section-label">
          <span>Unresolved comments ({pr.threads.length})</span>
        </div>
        {pr.threads.length === 0 ? (
          <p className="prp-subtle">No unresolved review comments.</p>
        ) : (
          pr.threads.map((thread) => {
            const first = thread.comments[0];
            if (!first) return null;
            const replies = thread.comments.slice(1);
            return (
              <article key={thread.id} className="prp-thread">
                <div className="prp-thread-head">
                  <span className="prp-file-loc gm-mono" title={thread.path}>
                    {shortPath(thread.path)}
                    {thread.line !== null && <span className="prp-line-tag">:{thread.line}</span>}
                  </span>
                  <button
                    type="button"
                    className="prp-quote-btn"
                    onClick={() => onQuote(formatPrThreadQuote(pr.number, thread))}
                  >
                    Quote
                  </button>
                </div>
                <div className="prp-thread-body">
                  <div className="prp-author-row">
                    <strong>@{first.author}</strong>
                    <span>{formatShortTime(first.createdAt)}</span>
                  </div>
                  {thread.codeSnippet && (
                    <div className="prp-code-snip gm-mono">{thread.codeSnippet}</div>
                  )}
                  <p className="prp-comment-text">{first.body}</p>
                  {replies.map((reply) => (
                    <div key={reply.id} className="prp-thread-reply">
                      <div className="prp-author-row">
                        <strong>@{reply.author}</strong>
                        <span>{formatShortTime(reply.createdAt)}</span>
                      </div>
                      <p className="prp-comment-text">{reply.body}</p>
                    </div>
                  ))}
                </div>
              </article>
            );
          })
        )}

        <details className="prp-details">
          <summary>
            <span>
              Changed files ({pr.changedFiles}) ·{" "}
              <span className="ws-stat-add gm-mono">+{pr.additions}</span>{" "}
              <span className="ws-stat-del gm-mono">-{pr.deletions}</span>
            </span>
            <span aria-hidden="true">▾</span>
          </summary>
          <div className="prp-details-body">
            {pr.files.map((file) => (
              <div key={file.path} className="prp-file-row">
                <span className="gm-mono prp-file-path" title={file.path}>
                  {file.path}
                </span>
                <span className="gm-mono prp-file-stats">
                  <span className="ws-stat-add">+{file.additions}</span>{" "}
                  <span className="ws-stat-del">-{file.deletions}</span>
                </span>
              </div>
            ))}
          </div>
        </details>
      </div>
    </aside>
  );
}
