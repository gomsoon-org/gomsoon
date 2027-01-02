// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspacePullRequestResponse } from "@gomsoon/protocol";
import { PrReviewPanel, formatPrCheckQuote, formatPrThreadQuote } from "./PrReviewPanel";
import { addReply, draftReplies, isIncomplete, renderReplies } from "./passage-replies";

const OPEN_PR: WorkspacePullRequestResponse = {
  workspaceId: "ws-1",
  branch: "feat/pr-review-panel",
  status: "open",
  fetchedAt: "2027-01-02T08:00:00.000Z",
  pr: {
    number: 346,
    title: "feat(pr): add GitHub PR review panel",
    url: "https://github.com/gomsoon-org/gomsoon/pull/346",
    state: "OPEN",
    isDraft: false,
    reviewDecision: "CHANGES_REQUESTED",
    headRefName: "feat/pr-review-panel",
    baseRefName: "main",
    additions: 412,
    deletions: 68,
    changedFiles: 2,
    checks: [
      {
        id: "chk-1",
        name: "daemon-test (shard 2/4)",
        state: "fail",
        summary: "CI · failure",
        detailsUrl: "https://github.com/gomsoon-org/gomsoon/actions/runs/2",
      },
      {
        id: "chk-2",
        name: "build-and-other",
        state: "pass",
        summary: "CI · success",
      },
    ],
    threads: [
      {
        id: "th-1",
        path: "packages/daemon/src/git/pr-service.ts",
        line: 84,
        isResolved: false,
        isOutdated: false,
        codeSnippet: "+const out = await runGh(cwd, args);",
        comments: [
          {
            id: "c-1",
            author: "alex-reviewer",
            body: "Add an explicit 10s timeout when offline.",
            createdAt: "2027-01-02T07:50:00.000Z",
          },
        ],
      },
    ],
    files: [
      { path: "packages/daemon/src/git/pr-service.ts", additions: 300, deletions: 0 },
      { path: "packages/web/src/components/PrReviewPanel.tsx", additions: 112, deletions: 68 },
    ],
  },
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("PrReviewPanel", () => {
  it("renders open PR metadata, failing checks, unresolved threads with code snippets, and quotes into composer", () => {
    const quotes: string[] = [];
    const onRefresh = vi.fn();

    act(() => {
      root.render(
        <PrReviewPanel
          data={OPEN_PR}
          loading={false}
          onRefresh={onRefresh}
          onQuote={(q) => quotes.push(q)}
        />,
      );
    });

    const text = host.textContent ?? "";
    expect(text).toContain("#346");
    expect(text).toContain("feat(pr): add GitHub PR review panel");
    expect(text).toContain("Changes requested");
    expect(text).toContain("Failing checks (1)");
    expect(text).toContain("Unresolved comments (1)");
    expect(text).toContain("+const out = await runGh(cwd, args);");
    expect(text).toContain("Add an explicit 10s timeout when offline.");

    const quoteButtons = [...host.querySelectorAll("button")].filter((b) => b.textContent === "Quote");
    expect(quoteButtons).toHaveLength(2);

    act(() => {
      quoteButtons[0]!.click();
      quoteButtons[1]!.click();
    });

    expect(quotes[0]).toBe(formatPrCheckQuote(346, OPEN_PR.pr!.checks[0]!));
    expect(quotes[1]).toBe(formatPrThreadQuote(346, OPEN_PR.pr!.threads[0]!));

    // Verify composer draft quote cards accept PR quotes without requiring per-card notes
    let draft = addReply("", { id: "r1", quote: quotes[0]!, text: "", source: "pr" });
    draft = addReply(draft, { id: "r2", quote: quotes[1]!, text: "", source: "pr" });
    const replies = draftReplies(draft);
    expect(replies).toHaveLength(2);
    expect(replies.some(isIncomplete)).toBe(false);

    const rendered = renderReplies(replies, "Please fix both items.");
    expect(rendered).toContain("> [PR #346] CI failed: daemon-test (shard 2/4)");
    expect(rendered).toContain("> [PR #346] packages/daemon/src/git/pr-service.ts:84 (@alex-reviewer)");
    expect(rendered).toContain("Please fix both items.");
  });

  it("renders quiet empty states when no PR is open or gh is unavailable", () => {
    const onRefresh = vi.fn();

    act(() => {
      root.render(
        <PrReviewPanel
          data={{
            workspaceId: "ws-1",
            branch: "feat/new-idea",
            status: "no_pr",
            fetchedAt: "2027-01-02T08:00:00.000Z",
            pr: null,
          }}
          loading={false}
          onRefresh={onRefresh}
          onQuote={() => {}}
        />,
      );
    });

    expect(host.textContent).toContain("No open pull request");
    const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Check again");
    expect(retryBtn).toBeDefined();
    act(() => retryBtn!.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <PrReviewPanel
          data={{
            workspaceId: "ws-1",
            branch: "feat/new-idea",
            status: "gh_not_authenticated",
            fetchedAt: "2027-01-02T08:00:00.000Z",
            pr: null,
          }}
          loading={false}
          onRefresh={onRefresh}
          onQuote={() => {}}
        />,
      );
    });
    expect(host.textContent).toContain("GitHub CLI not signed in");
  });
});
