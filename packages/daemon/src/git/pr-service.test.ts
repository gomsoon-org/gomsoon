import { describe, expect, it, vi } from "vitest";
import {
  extractCodeSnippet,
  fetchWorkspacePullRequest,
  hasGitHubRemote,
  parseGitHubPrUrl,
  type ExecGhFn,
  type ExecGitFn,
} from "./pr-service.js";

const okGit = (stdout: string) => ({
  exitCode: 0,
  stdout,
  stderr: "",
  maxBufferExceeded: false,
});

const failGit = (exitCode = 1, stderr = "") => ({
  exitCode,
  stdout: "",
  stderr,
  maxBufferExceeded: false,
});

const sshRemote = (host: string, repo: string) => `git\u0040${host}:${repo}`;
const sshUrlRemote = (host: string, repo: string) => `ssh://git\u0040${host}/${repo}`;

describe("pr-service helpers", () => {
  it("detects GitHub remotes across HTTPS and SSH formats", () => {
    expect(hasGitHubRemote("origin\thttps://github.com/gomsoon-org/gomsoon.git (fetch)")).toBe(true);
    expect(hasGitHubRemote(`origin\t${sshRemote("github.com", "gomsoon-org/gomsoon.git")} (fetch)`)).toBe(true);
    expect(hasGitHubRemote(`origin\t${sshUrlRemote("github.com", "gomsoon-org/gomsoon.git")} (push)`)).toBe(true);
    expect(hasGitHubRemote(`origin\t${sshRemote("gitlab.com", "acme/app.git")} (fetch)`)).toBe(false);
    expect(hasGitHubRemote("")).toBe(false);
  });

  it("parses GitHub PR URLs", () => {
    expect(parseGitHubPrUrl("https://github.com/gomsoon-org/gomsoon/pull/346")).toEqual({
      owner: "gomsoon-org",
      repo: "gomsoon",
      number: 346,
    });
    expect(parseGitHubPrUrl("https://gitlab.com/acme/app/-/merge_requests/12")).toBeNull();
  });

  it("extracts a concise code snippet from diffHunk", () => {
    const hunk = [
      "@@ -80,5 +80,6 @@",
      " export async function load() {",
      "+  const out = await runGh(cwd, ['pr', 'view']);",
      " }",
    ].join("\n");
    expect(extractCodeSnippet(hunk)).toBe("}");
    expect(extractCodeSnippet("@@ -1,2 +1,2 @@\n+const timeoutMs = 10_000;\n")).toBe("+const timeoutMs = 10_000;");
    expect(extractCodeSnippet(undefined)).toBeUndefined();
  });
});

describe("fetchWorkspacePullRequest", () => {
  const fixedNow = () => new Date("2027-01-02T08:00:00.000Z");

  it("returns not_git_repo without invoking gh", async () => {
    const execGit = vi.fn<ExecGitFn>(async () => failGit(128, "not a git repository"));
    const execGh = vi.fn<ExecGhFn>();

    const result = await fetchWorkspacePullRequest({
      workspaceId: "ws-1",
      cwd: "/repo",
      execGit,
      execGh,
      now: fixedNow,
    });

    expect(result).toEqual({
      workspaceId: "ws-1",
      branch: null,
      status: "not_git_repo",
      fetchedAt: "2027-01-02T08:00:00.000Z",
      pr: null,
    });
    expect(execGh).not.toHaveBeenCalled();
  });

  it("returns no_pr on detached HEAD without invoking gh", async () => {
    const execGit = vi.fn<ExecGitFn>(async (_cwd, args) => {
      if (args[0] === "rev-parse") return okGit("true\n");
      if (args[0] === "symbolic-ref") return failGit(1);
      return okGit("");
    });
    const execGh = vi.fn<ExecGhFn>();

    const result = await fetchWorkspacePullRequest({
      workspaceId: "ws-1",
      cwd: "/repo",
      execGit,
      execGh,
      now: fixedNow,
    });

    expect(result.status).toBe("no_pr");
    expect(result.branch).toBeNull();
    expect(result.pr).toBeNull();
    expect(execGh).not.toHaveBeenCalled();
  });

  it("returns no_github_remote when remotes do not point to GitHub", async () => {
    const execGit = vi.fn<ExecGitFn>(async (_cwd, args) => {
      if (args[0] === "rev-parse") return okGit("true\n");
      if (args[0] === "symbolic-ref") return okGit("feat/local\n");
      if (args[0] === "remote") return okGit(`origin\t${sshRemote("gitlab.com", "acme/app.git")} (fetch)\n`);
      return okGit("");
    });
    const execGh = vi.fn<ExecGhFn>();

    const result = await fetchWorkspacePullRequest({
      workspaceId: "ws-1",
      cwd: "/repo",
      execGit,
      execGh,
      now: fixedNow,
    });

    expect(result.status).toBe("no_github_remote");
    expect(result.branch).toBe("feat/local");
    expect(execGh).not.toHaveBeenCalled();
  });

  it("degrades quietly when gh is missing, unauthenticated, timed out, or no PR exists", async () => {
    const execGit = vi.fn<ExecGitFn>(async (_cwd, args) => {
      if (args[0] === "rev-parse") return okGit("true\n");
      if (args[0] === "symbolic-ref") return okGit("feat/pr-review-panel\n");
      return okGit(`origin\t${sshRemote("github.com", "gomsoon-org/gomsoon.git")} (fetch)\n`);
    });

    const cases: Array<{ gh: Awaited<ReturnType<ExecGhFn>>; expected: string }> = [
      {
        gh: { exitCode: -1, stdout: "", stderr: "spawn gh ENOENT", notFound: true, timedOut: false },
        expected: "gh_not_installed",
      },
      {
        gh: { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login", notFound: false, timedOut: false },
        expected: "gh_not_authenticated",
      },
      {
        gh: { exitCode: 1, stdout: "", stderr: "no pull requests found for branch \"feat/pr-review-panel\"", notFound: false, timedOut: false },
        expected: "no_pr",
      },
      {
        gh: { exitCode: -1, stdout: "", stderr: "timed out", notFound: false, timedOut: true },
        expected: "unavailable",
      },
    ];

    for (const c of cases) {
      const result = await fetchWorkspacePullRequest({
        workspaceId: "ws-1",
        cwd: "/repo",
        execGit,
        execGh: async () => c.gh,
        now: fixedNow,
      });
      expect(result.status).toBe(c.expected);
      expect(result.pr).toBeNull();
    }
  });

  it("treats merged or closed PRs as no_pr", async () => {
    const execGit = vi.fn<ExecGitFn>(async (_cwd, args) => {
      if (args[0] === "rev-parse") return okGit("true\n");
      if (args[0] === "symbolic-ref") return okGit("feat/done\n");
      return okGit("origin\thttps://github.com/gomsoon-org/gomsoon.git (fetch)\n");
    });
    const execGh = vi.fn<ExecGhFn>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        number: 10,
        title: "Old PR",
        url: "https://github.com/gomsoon-org/gomsoon/pull/10",
        state: "MERGED",
        isDraft: false,
        reviewDecision: "APPROVED",
        headRefName: "feat/done",
        baseRefName: "main",
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        statusCheckRollup: [],
        files: [],
      }),
      stderr: "",
      notFound: false,
      timedOut: false,
    }));

    const result = await fetchWorkspacePullRequest({
      workspaceId: "ws-1",
      cwd: "/repo",
      execGit,
      execGh,
      now: fixedNow,
    });
    expect(result.status).toBe("no_pr");
    expect(result.pr).toBeNull();
  });

  it("parses open PR metadata, sorted checks, changed files, and unresolved review threads with code snippets", async () => {
    const execGit = vi.fn<ExecGitFn>(async (_cwd, args) => {
      if (args[0] === "rev-parse") return okGit("true\n");
      if (args[0] === "symbolic-ref") return okGit("feat/pr-review-panel\n");
      return okGit("origin\thttps://github.com/gomsoon-org/gomsoon.git (fetch)\n");
    });
    const execGh = vi.fn<ExecGhFn>(async (_cwd, args) => {
      if (args[0] === "pr") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 346,
            title: "feat(pr): add PR review panel",
            url: "https://github.com/gomsoon-org/gomsoon/pull/346",
            state: "OPEN",
            isDraft: false,
            reviewDecision: "CHANGES_REQUESTED",
            headRefName: "feat/pr-review-panel",
            baseRefName: "main",
            additions: 412,
            deletions: 68,
            changedFiles: 2,
            statusCheckRollup: [
              {
                __typename: "CheckRun",
                name: "build-and-other",
                status: "COMPLETED",
                conclusion: "SUCCESS",
                workflowName: "CI",
                detailsUrl: "https://github.com/gomsoon-org/gomsoon/actions/runs/1",
              },
              {
                __typename: "CheckRun",
                name: "daemon-test (shard 2/4)",
                status: "COMPLETED",
                conclusion: "FAILURE",
                workflowName: "CI",
                detailsUrl: "https://github.com/gomsoon-org/gomsoon/actions/runs/2",
              },
              {
                __typename: "StatusContext",
                context: "deploy/preview",
                state: "PENDING",
                description: "Building preview",
                targetUrl: "https://example.com/preview",
              },
            ],
            files: [
              { path: "packages/daemon/src/git/pr-service.ts", additions: 300, deletions: 0 },
              { path: "packages/web/src/components/PrReviewPanel.tsx", additions: 112, deletions: 68 },
            ],
          }),
          stderr: "",
          notFound: false,
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "th-resolved",
                      isResolved: true,
                      isOutdated: false,
                      path: "README.md",
                      line: 5,
                      originalLine: 5,
                      comments: {
                        nodes: [
                          {
                            id: "c-res",
                            body: "Already fixed",
                            createdAt: "2027-01-02T07:00:00Z",
                            url: "https://github.com/gomsoon-org/gomsoon/pull/346#discussion_r1",
                            diffHunk: "@@ -1,2 +1,2 @@\n+hello",
                            author: { login: "alice" },
                          },
                        ],
                      },
                    },
                    {
                      id: "th-open",
                      isResolved: false,
                      isOutdated: false,
                      path: "packages/daemon/src/git/pr-service.ts",
                      line: null,
                      originalLine: 84,
                      comments: {
                        nodes: [
                          {
                            id: "c-open",
                            body: "Guard against gh timing out when offline.",
                            createdAt: "2027-01-02T07:45:00Z",
                            url: "https://github.com/gomsoon-org/gomsoon/pull/346#discussion_r2",
                            diffHunk: "@@ -80,3 +80,4 @@\n const x = 1;\n+const out = await runGh(cwd, args);",
                            author: { login: "alex-reviewer" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
        stderr: "",
        notFound: false,
        timedOut: false,
      };
    });

    const result = await fetchWorkspacePullRequest({
      workspaceId: "ws-1",
      cwd: "/repo",
      execGit,
      execGh,
      now: fixedNow,
    });

    expect(result.status).toBe("open");
    expect(result.pr?.number).toBe(346);
    expect(result.pr?.reviewDecision).toBe("CHANGES_REQUESTED");
    // Failing check sorted first, then pending, then pass
    expect(result.pr?.checks.map((c) => [c.name, c.state])).toEqual([
      ["daemon-test (shard 2/4)", "fail"],
      ["deploy/preview", "pending"],
      ["build-and-other", "pass"],
    ]);
    // Only unresolved thread returned, with originalLine fallback and extracted snippet
    expect(result.pr?.threads).toHaveLength(1);
    expect(result.pr?.threads[0]).toMatchObject({
      id: "th-open",
      path: "packages/daemon/src/git/pr-service.ts",
      line: 84,
      isResolved: false,
      codeSnippet: "+const out = await runGh(cwd, args);",
    });
    expect(result.pr?.threads[0]?.comments[0]?.author).toBe("alex-reviewer");
    expect(result.pr?.files).toHaveLength(2);
  });
});
