/** Runs in a fresh job. The app writes only to the Gomsoon repository. */
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { apply, check, hex, load, number, target } from "./catalog.mjs";
import { github } from "./http.mjs";

const messages = {
  hold: "Maintainer review needed. No listing change was approved.",
  reject: "This release does not meet the free, English-language listing policy. Please correct the listing and submit a new tag.",
  dismiss: "The source review did not substantiate this report. No listing change was made.",
  approve: "The release passed review. Publication is pending required checks and merge.",
  block: "Two source reviews found harmful behavior in this exact revision. The proposed block takes effect after required checks and merge.",
};
const stages = {
  form: "Check the issue title, fields and requested revision.",
  ownership: "Public repository ownership could not be verified.",
  release: "The release tag or its history could not be verified.",
  source: "Check the source tree, manifest, version, media and plugin ID.",
  quota: "No review slot is available. Retry this issue after the limit resets or the quota service recovers.",
  review: "The review was unavailable or inconclusive.",
  size: "The listing and setup commands exceed the automatic publication limit.",
};
const title = "chore(marketplace): apply plugin review results";
const body = "Update the catalog for the reviewed plugin revisions. Preserve prior release identities for reports.";
async function prepare({ entries, blocked, history }, { api, base, run }) {
  const route = "/repos/" + target;
  check(hex(base) && /^\d+-\d+$/.test(run));
  const main = await api(route + "/branches/main");
  check(main.commit.sha === base && main.protected && main.protection?.required_status_checks?.contexts?.length);
  check(hex(main.commit.commit.tree.sha));
  const branch = "marketplace/" + run;
  const file = (name, data) => ({
    path: `marketplace/${name}.json`, mode: "100644", type: "blob", content: JSON.stringify(data, null, 2) + "\n",
  });
  const tree = await api(route + "/git/trees", {
    base_tree: main.commit.commit.tree.sha,
    tree: [file("catalog", { entries, blocked }), file("history", history)],
  });
  check(hex(tree.sha));
  const commit = await api(route + "/git/commits", {
    message: title + "\n\n" + body, tree: tree.sha, parents: [base],
  });
  check(hex(commit.sha));
  await api(route + "/git/refs", { ref: "refs/heads/" + branch, sha: commit.sha });
  const pr = await api(route + "/pulls", { head: branch, base: "main", title, body });
  check(number(pr.number) && pr.head.sha === commit.sha);
  return { number: pr.number, branch, sha: commit.sha };
}

export async function publish(state, plans, options) {
  check(Array.isArray(plans) && plans.length > 0 && plans.length <= 4);
  check(plans.every(p => p.candidate === undefined || hex(p.candidate)));
  const result = apply(state, plans);
  const changed = plans.some(p => p.action === "approve" || p.action === "block");
  const pr = changed ? await prepare(result, options) : null;
  const { api } = options;
  for (const { action, issue, candidate, row, commit, stage } of plans) {
    const revision = row?.commit ?? commit ?? candidate;
    check(revision === undefined || hex(revision));
    const explanation = action === "hold" && Object.hasOwn(stages, stage) ? " " + stages[stage] : "";
    const ref = revision ? " Revision `" + revision + "`." : "";
    const link = ["approve", "block"].includes(action) ? " See #" + pr.number + "." : "";
    const marker = candidate && hex(candidate) ? `\n<!-- reviewed:${candidate} -->` : "";
    await api(`/repos/${target}/issues/${issue}/comments`, { body: messages[action] + explanation + ref + link + marker });
    if (action === "hold") {
      await api(`/repos/${target}/issues/${issue}/labels`, { labels: ["marketplace: needs review"] });
    }
  }
  if (!pr) return;
  await mergeAfterChecks(pr, options);
}

export async function mergeAfterChecks({ number: n, branch, sha }, { api, base, wait = pause }) {
  const route = "/repos/" + target;
  const url = route + "/pulls/" + n;
  check(number(n) && hex(sha) && hex(base));
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt) await wait(15_000);
    const checks = await api(`${route}/commits/${sha}/check-runs?filter=latest&per_page=100`);
    const statuses = await api(`${route}/commits/${sha}/status?per_page=100`);
    const runs = checks.check_runs;
    check(checks.total_count === runs.length && statuses.total_count === statuses.statuses.length);
    check(runs.every(r => r.head_sha === sha && (r.status !== "completed" || r.conclusion === "success")));
    check(statuses.statuses.every(s => ["pending", "success"].includes(s.state)));
    if (runs.some(r => r.status !== "completed") || statuses.statuses.some(s => s.state === "pending")) continue;
    const jobs = new Set(runs.filter(r => r.app?.slug === "github-actions").map(r => r.name));
    if (!["verify", "relay-stack", "marketplace-checks"].every(job => jobs.has(job))) continue;

    const main = await api(route + "/branches/main");
    const required = main.protection?.required_status_checks?.contexts;
    const green = new Set([...runs.map(r => r.name), ...statuses.statuses.map(s => s.context)]);
    check(main.protected && main.commit.sha === base && required?.length && required.every(name => green.has(name)));
    const reviews = await api(url + "/reviews?per_page=100");
    check(reviews.length < 100 && reviews.every(r => r.state === "APPROVED" && r.commit_id === sha));
    const pr = await api(url);
    check(pr.state === "open" && pr.draft === false && pr.base.ref === "main" && pr.base.sha === base &&
      pr.head.sha === sha && pr.head.ref === branch && pr.head.repo.full_name === target &&
      pr.comments === 0 && pr.review_comments === 0 &&
      !pr.requested_reviewers.length && !pr.requested_teams.length);
    if (pr.mergeable === null || pr.mergeable_state === "unknown") continue;
    check(pr.mergeable === true && pr.mergeable_state === "clean");
    const merged = await api(url + "/merge", {
      sha, merge_method: "squash", commit_title: title, commit_message: body,
    }, "PUT");
    check(merged.merged === true && hex(merged.sha));
    const stored = await api(route + "/commits/" + merged.sha);
    check(stored.sha === merged.sha && stored.commit.message.trim() === title + "\n\n" + body);
    return;
  }
  throw new Error("Required checks did not finish. The marketplace pull request remains open.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  check(env.GITHUB_REPOSITORY === target && env.GITHUB_REF === "refs/heads/main");
  const plans = JSON.parse(Buffer.from(env.MARKET_DECISIONS, "base64").toString("utf8"));
  await publish(await load(), plans, {
    api: github(env.MARKET_PUBLISH_TOKEN), base: env.GITHUB_SHA, run: env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT,
  });
}
