import { execFile } from "node:child_process";
import type {
  PullRequestChangedFile,
  PullRequestCheck,
  PullRequestCheckState,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  WorkspacePullRequestResponse,
} from "@gomsoon/protocol";
import { runGit, type GitExecResult } from "./run-git.js";

const GH_TIMEOUT_MS = 10_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;

export interface GhExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  notFound: boolean;
  timedOut: boolean;
}

export type ExecGitFn = (cwd: string, args: string[]) => Promise<GitExecResult>;
export type ExecGhFn = (cwd: string, args: string[], timeoutMs?: number) => Promise<GhExecResult>;

export function runGh(
  cwd: string,
  args: string[],
  timeoutMs = GH_TIMEOUT_MS,
): Promise<GhExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      "gh",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: GH_MAX_BUFFER,
        encoding: "utf8",
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({
            exitCode: 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            notFound: false,
            timedOut: false,
          });
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        const notFound = err.code === "ENOENT";
        const timedOut = Boolean(err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
        const exited = typeof err.code === "number";
        resolvePromise({
          exitCode: exited ? (err.code as unknown as number) : -1,
          stdout: stdout ?? "",
          stderr: exited ? (stderr ?? "") : stderr || err.message,
          notFound,
          timedOut,
        });
      },
    );
  });
}

const GITHUB_REMOTE_RE = /(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i;
const GITHUB_PR_URL_RE = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i;

export function hasGitHubRemote(remoteOutput: string): boolean {
  for (const line of remoteOutput.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const url = parts[1];
    if (url && GITHUB_REMOTE_RE.test(url)) return true;
  }
  return false;
}

export function parseGitHubPrUrl(url: string): { owner: string; repo: string; number: number } | null {
  const match = GITHUB_PR_URL_RE.exec(url.trim());
  if (!match) return null;
  const number = Number.parseInt(match[3]!, 10);
  if (!Number.isFinite(number) || number <= 0) return null;
  return { owner: match[1]!, repo: match[2]!, number };
}

export function extractCodeSnippet(diffHunk: string | null | undefined): string | undefined {
  if (!diffHunk) return undefined;
  const lines = diffHunk
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith("@@"));
  const last = lines.at(-1);
  if (!last) return undefined;
  const normalized = last.replace(/^ /, "").trim();
  if (!normalized) return undefined;
  return normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
}

const CHECK_STATE_ORDER: Record<PullRequestCheckState, number> = {
  fail: 0,
  pending: 1,
  pass: 2,
  neutral: 3,
  skipped: 4,
};

function normalizeCheckState(raw: Record<string, unknown>): PullRequestCheckState {
  const conclusion = typeof raw.conclusion === "string" ? raw.conclusion.toUpperCase() : "";
  const status = typeof raw.status === "string" ? raw.status.toUpperCase() : "";
  const state = typeof raw.state === "string" ? raw.state.toUpperCase() : "";

  if (conclusion) {
    if (conclusion === "SUCCESS") return "pass";
    if (
      conclusion === "FAILURE" ||
      conclusion === "TIMED_OUT" ||
      conclusion === "CANCELLED" ||
      conclusion === "STARTUP_FAILURE" ||
      conclusion === "ACTION_REQUIRED" ||
      conclusion === "STALE"
    ) {
      return "fail";
    }
    if (conclusion === "SKIPPED") return "skipped";
    if (conclusion === "NEUTRAL") return "neutral";
  }

  if (status) {
    if (
      status === "IN_PROGRESS" ||
      status === "QUEUED" ||
      status === "PENDING" ||
      status === "WAITING" ||
      status === "REQUESTED"
    ) {
      return "pending";
    }
  }

  if (state) {
    if (state === "SUCCESS") return "pass";
    if (state === "FAILURE" || state === "ERROR") return "fail";
    if (state === "PENDING" || state === "EXPECTED") return "pending";
  }

  return "pending";
}

function parseChecks(rawChecks: unknown): PullRequestCheck[] {
  if (!Array.isArray(rawChecks)) return [];
  const checks: PullRequestCheck[] = [];
  rawChecks.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const item = entry as Record<string, unknown>;
    const name =
      (typeof item.name === "string" && item.name.trim()) ||
      (typeof item.context === "string" && item.context.trim()) ||
      `Check ${index + 1}`;
    const state = normalizeCheckState(item);
    const workflow = typeof item.workflowName === "string" && item.workflowName.trim() ? item.workflowName.trim() : "";
    const description =
      typeof item.description === "string" && item.description.trim() ? item.description.trim() : "";
    const conclusion =
      typeof item.conclusion === "string" && item.conclusion.trim() ? item.conclusion.trim().toLowerCase() : "";
    const status = typeof item.status === "string" && item.status.trim() ? item.status.trim().toLowerCase() : "";
    const summary =
      description ||
      [workflow, conclusion || status].filter(Boolean).join(" · ") ||
      undefined;
    const detailsUrl =
      (typeof item.detailsUrl === "string" && item.detailsUrl) ||
      (typeof item.targetUrl === "string" && item.targetUrl) ||
      undefined;
    const id =
      (typeof item.id === "string" && item.id) ||
      `${name}:${index}`;
    checks.push({ id, name, state, summary, detailsUrl });
  });
  return checks.sort((a, b) => CHECK_STATE_ORDER[a.state] - CHECK_STATE_ORDER[b.state]);
}

function parseFiles(rawFiles: unknown): PullRequestChangedFile[] {
  if (!Array.isArray(rawFiles)) return [];
  const files: PullRequestChangedFile[] = [];
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.path !== "string" || !item.path) continue;
    const additions = typeof item.additions === "number" && Number.isFinite(item.additions) ? Math.max(0, Math.trunc(item.additions)) : 0;
    const deletions = typeof item.deletions === "number" && Number.isFinite(item.deletions) ? Math.max(0, Math.trunc(item.deletions)) : 0;
    files.push({ path: item.path, additions, deletions });
  }
  return files;
}

function parseReviewDecision(raw: unknown): PullRequestReviewDecision | null {
  if (raw === "APPROVED" || raw === "CHANGES_REQUESTED" || raw === "REVIEW_REQUIRED") {
    return raw;
  }
  return null;
}

const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 20) {
            nodes {
              id
              body
              createdAt
              url
              diffHunk
              author {
                login
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

export function parseReviewThreadsPayload(rawJson: string): PullRequestReviewThread[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const nodes = (parsed as {
    data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown[] } } } };
  })?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(nodes)) return [];

  const threads: PullRequestReviewThread[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const item = node as Record<string, unknown>;
    const isResolved = item.isResolved === true;
    if (isResolved) continue;
    const path = typeof item.path === "string" ? item.path : "";
    if (!path) continue;
    const line =
      typeof item.line === "number" && Number.isFinite(item.line)
        ? Math.trunc(item.line)
        : typeof item.originalLine === "number" && Number.isFinite(item.originalLine)
          ? Math.trunc(item.originalLine)
          : null;
    const commentNodes = (item.comments as { nodes?: unknown[] } | undefined)?.nodes;
    if (!Array.isArray(commentNodes) || commentNodes.length === 0) continue;

    let firstDiffHunk: string | undefined;
    const comments: PullRequestReviewThread["comments"] = [];
    for (const rawComment of commentNodes) {
      if (!rawComment || typeof rawComment !== "object") continue;
      const comment = rawComment as Record<string, unknown>;
      const body = typeof comment.body === "string" ? comment.body.trim() : "";
      if (!body) continue;
      if (!firstDiffHunk && typeof comment.diffHunk === "string") {
        firstDiffHunk = comment.diffHunk;
      }
      const authorObj = comment.author as { login?: unknown } | null | undefined;
      const author = typeof authorObj?.login === "string" && authorObj.login ? authorObj.login : "reviewer";
      comments.push({
        id: typeof comment.id === "string" && comment.id ? comment.id : `c-${comments.length}`,
        author,
        body,
        createdAt: typeof comment.createdAt === "string" ? comment.createdAt : "",
        url: typeof comment.url === "string" ? comment.url : undefined,
      });
    }
    if (comments.length === 0) continue;

    threads.push({
      id: typeof item.id === "string" && item.id ? item.id : `t-${threads.length}`,
      path,
      line,
      isResolved: false,
      isOutdated: item.isOutdated === true,
      codeSnippet: extractCodeSnippet(firstDiffHunk),
      comments,
    });
  }
  return threads;
}

const PR_VIEW_FIELDS = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "reviewDecision",
  "headRefName",
  "baseRefName",
  "additions",
  "deletions",
  "changedFiles",
  "statusCheckRollup",
  "files",
].join(",");

export interface FetchWorkspacePullRequestInput {
  workspaceId: string;
  cwd: string;
  execGit?: ExecGitFn;
  execGh?: ExecGhFn;
  now?: () => Date;
}

export async function fetchWorkspacePullRequest(
  input: FetchWorkspacePullRequestInput,
): Promise<WorkspacePullRequestResponse> {
  const execGitFn = input.execGit ?? ((cwd, args) => runGit(cwd, args));
  const execGhFn = input.execGh ?? runGh;
  const fetchedAt = (input.now ? input.now() : new Date()).toISOString();

  const makeEmpty = (
    status: WorkspacePullRequestResponse["status"],
    branch: string | null,
  ): WorkspacePullRequestResponse => ({
    workspaceId: input.workspaceId,
    branch,
    status,
    fetchedAt,
    pr: null,
  });

  const inside = await execGitFn(input.cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return makeEmpty("not_git_repo", null);
  }

  const branchRes = await execGitFn(input.cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  if (!branch) {
    return makeEmpty("no_pr", null);
  }

  const remotesRes = await execGitFn(input.cwd, ["remote", "-v"]);
  if (remotesRes.exitCode !== 0 || !hasGitHubRemote(remotesRes.stdout)) {
    return makeEmpty("no_github_remote", branch);
  }

  const prRes = await execGhFn(input.cwd, ["pr", "view", "--json", PR_VIEW_FIELDS]);
  if (prRes.notFound) {
    return makeEmpty("gh_not_installed", branch);
  }
  if (prRes.timedOut) {
    return makeEmpty("unavailable", branch);
  }
  if (prRes.exitCode !== 0) {
    const errText = `${prRes.stderr}\n${prRes.stdout}`;
    if (/not logged into|gh auth login|authentication|http 401|bad credentials/i.test(errText)) {
      return makeEmpty("gh_not_authenticated", branch);
    }
    if (/no pull requests found/i.test(errText)) {
      return makeEmpty("no_pr", branch);
    }
    return makeEmpty("unavailable", branch);
  }

  let rawPr: Record<string, unknown>;
  try {
    const parsed = JSON.parse(prRes.stdout);
    if (!parsed || typeof parsed !== "object") {
      return makeEmpty("unavailable", branch);
    }
    rawPr = parsed as Record<string, unknown>;
  } catch {
    return makeEmpty("unavailable", branch);
  }

  const state = rawPr.state === "OPEN" || rawPr.state === "CLOSED" || rawPr.state === "MERGED" ? rawPr.state : null;
  if (state !== "OPEN") {
    return makeEmpty("no_pr", branch);
  }

  const number = typeof rawPr.number === "number" && Number.isFinite(rawPr.number) ? Math.trunc(rawPr.number) : 0;
  const url = typeof rawPr.url === "string" ? rawPr.url : "";
  if (number <= 0 || !url) {
    return makeEmpty("unavailable", branch);
  }

  let threads: PullRequestReviewThread[] = [];
  const parsedUrl = parseGitHubPrUrl(url);
  if (parsedUrl) {
    const gqlRes = await execGhFn(input.cwd, [
      "api",
      "graphql",
      "-F",
      `owner=${parsedUrl.owner}`,
      "-F",
      `name=${parsedUrl.repo}`,
      "-F",
      `number=${parsedUrl.number}`,
      "-f",
      `query=${REVIEW_THREADS_QUERY}`,
    ]);
    if (gqlRes.exitCode === 0 && gqlRes.stdout.trim()) {
      threads = parseReviewThreadsPayload(gqlRes.stdout);
    }
  }

  const files = parseFiles(rawPr.files);
  const changedFiles =
    typeof rawPr.changedFiles === "number" && Number.isFinite(rawPr.changedFiles)
      ? Math.max(0, Math.trunc(rawPr.changedFiles))
      : files.length;

  return {
    workspaceId: input.workspaceId,
    branch,
    status: "open",
    fetchedAt,
    pr: {
      number,
      title: typeof rawPr.title === "string" ? rawPr.title : `PR #${number}`,
      url,
      state,
      isDraft: rawPr.isDraft === true,
      reviewDecision: parseReviewDecision(rawPr.reviewDecision),
      headRefName: typeof rawPr.headRefName === "string" && rawPr.headRefName ? rawPr.headRefName : branch,
      baseRefName: typeof rawPr.baseRefName === "string" && rawPr.baseRefName ? rawPr.baseRefName : "main",
      additions:
        typeof rawPr.additions === "number" && Number.isFinite(rawPr.additions)
          ? Math.max(0, Math.trunc(rawPr.additions))
          : 0,
      deletions:
        typeof rawPr.deletions === "number" && Number.isFinite(rawPr.deletions)
          ? Math.max(0, Math.trunc(rawPr.deletions))
          : 0,
      changedFiles,
      checks: parseChecks(rawPr.statusCheckRollup),
      threads,
      files,
    },
  };
}
