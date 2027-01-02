import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { inspectIssue, inspectUpdates, modelReviewer } from "./review.mjs";
import { apply, load, validate } from "./catalog.mjs";
import { publish, mergeAfterChecks } from "./publish.mjs";

const now = "2026-12-28T00:00:00.000Z";
const empty = () => ({ entries: [], blocked: [], history: [] });
const repository = "Alice/my-tools";
const first = "a".repeat(40);
const next = "b".repeat(40);
const content = "export default function register() { /* demo */ }";
const image = Buffer.from("89504e470d0a1a0a00000000", "hex");
const owner = { type: "User", login: "Alice", id: 35 };
const metadata = { id: 65, full_name: repository, owner, visibility: "public", private: false };
const approve = ({ commit }) => ({ commit, decision: "approve", reason: "clear" });
const malicious = ({ commit }) => ({
  commit, decision: "malicious", reason: "unauthorized-data", file: "daemon.ts", quote: content,
});
function submission(path = "plugins/demo", tag = "demo-v1.0.0") {
  return {
    title: "[Plugin submission] Demo", number: 5, user: owner,
    body: `### Repository\n\nhttps://github.com/${repository}\n\n### Plugin folder\n\n${path}\n\n### Release tag\n\n${tag}`,
  };
}
function report(commit = first) {
  return {
    title: "[Plugin report] Demo", number: 6, user: { id: 54, login: "Bob" },
    body: `### Plugin ID\n\ndemo\n\n### Commit\n\n${commit}\n\n### Evidence\n\nPlease check the attached file behavior.`,
  };
}
function host(opts = {}) {
  const prefix = opts.root ? "" : "plugins/demo/";
  const tag = opts.root ? "v1.0.0" : "demo-v1.0.0";
  const tags = opts.tags ?? [{ name: tag, commit: { sha: first } }];
  const blobs = new Map();
  const seen = [];
  const read = async (path) => {
    seen.push(path);
    if (path.startsWith("/orgs/")) return opts.membership;
    if (path === `/repos/${repository}`) return opts.repo ?? metadata;
    const route = path.slice(`/repos/${repository}`.length);
    if (route.startsWith("/tags?")) return tags;
    if (route.startsWith("/git/commits/")) {
      const sha = route.split("/").at(-1);
      return { sha, tree: { sha } };
    }
    if (route.startsWith("/git/trees/")) {
      const sha = route.split("/").at(-1).split("?")[0];
      const files = {
        "gomsoon-plugin.json": JSON.stringify({
          id: "demo", name: "Demo", description: "Counts text.", requirements: { gomsoon: ">=0.1.0" },
          build: [["npm", "ci"]], version: sha === first ? "1.0.0" : "1.10.0",
          marketplace: { category: "Tools", overview: "Count words.", free: true, cover: "demo.png" },
          ...opts.manifest,
        }),
        "daemon.ts": content, "demo.png": image, ...opts.files,
      };
      const tree = Object.entries(files).map(([name, value]) => {
        const bytes = Buffer.from(value);
        const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        blobs.set(hash, { sha: hash, encoding: "base64", content: bytes.toString("base64") });
        return { type: "blob", mode: "100644", path: prefix + name, sha: hash, size: bytes.length };
      });
      if (prefix) tree.push({ type: "blob", mode: "100644", path: "other/daemon.ts", sha: first, size: 100 });
      return { sha, tree: tree.concat(opts.extra ?? []), truncated: opts.truncated ?? false };
    }
    if (route.startsWith("/git/blobs/")) return blobs.get(route.split("/").at(-1));
    throw new Error("Unexpected GitHub request");
  };
  return { read, seen };
}
const deps = (opts, review = approve) => ({ ...host(opts), review, now });
const run = (issue, options = deps(), state = empty()) => inspectIssue(issue, state, options);
async function listed() {
  return apply(empty(), [await run(submission())]);
}

test("the on-disk catalog and release history satisfy the bot invariants", async () => {
  validate(await load());
  for (const [name, fields] of [["submit", ["Repository", "Plugin folder", "Release tag"]],
    ["report", ["Plugin ID", "Commit", "Evidence"]]]) {
    const text = await readFile(new URL(`../.github/ISSUE_TEMPLATE/plugin-${name}.yml`, import.meta.url), "utf8");
    for (const label of fields) assert.ok(text.includes("label: " + label));
  }
});

test("review covers the exact tag, every file in this folder, setup and images", async () => {
  let reviews = 0;
  const options = deps({}, (input) => {
    reviews++;
    assert.equal(input.commit, first);
    assert.deepEqual(Object.keys(input.files).sort(), ["daemon.ts", "gomsoon-plugin.json"]);
    assert.equal(input.files["daemon.ts"], content);
    assert.deepEqual(input.build, [["npm", "ci"]]);
    assert.equal(input.images["demo.png"], "data:image/png;base64," + image.toString("base64"));
    return approve(input);
  });
  const plan = await run(submission(), options);
  const state = apply(empty(), [plan]);
  assert.equal(reviews, 1);
  assert.equal(plan.action, "approve");
  assert.equal(state.entries[0].author, owner.login);
  assert.equal(state.entries[0].cover, `https://raw.githubusercontent.com/${repository}/${first}/plugins/demo/demo.png`);
  assert.equal(state.history[0].repositoryId, metadata.id);
  assert.equal(state.entries[0].publishedAt, now);
  assert.equal(state.entries[0].counts, undefined);
  assert.equal((await run(submission("_No response_", "v1.0.0"), deps({root:true}))).entry.path, "");
});

test("review preserves optional declared permissions and rejects invalid permission lists", async () => {
  const withPerms = await run(submission(), deps({
    manifest: {
      marketplace: {
        category: "Tools", overview: "Count words.", free: true,
        permissions: ["Plugin storage", "Read workspace list"],
      },
    },
  }));
  assert.equal(withPerms.action, "approve");
  assert.deepEqual(withPerms.entry.permissions, ["Plugin storage", "Read workspace list"]);
  const nextState = apply(empty(), [withPerms]);
  assert.deepEqual(nextState.entries[0].permissions, ["Plugin storage", "Read workspace list"]);

  const invalidPerms = await run(submission(), deps({
    manifest: {
      marketplace: {
        category: "Tools", overview: "Count words.", free: true,
        permissions: ["   "],
      },
    },
  }));
  assert.equal(invalidPerms.action, "hold");
});

test("only a verified owner can register a public repository", async () => {
  const org = { ...metadata, owner: { ...owner, id: 999, type: "Organization" } };
  for (const repo of [{ ...metadata, private: true }, { ...metadata, visibility: "internal" },
      { ...metadata, owner: { ...owner, id: 999 } }, org]) {
    assert.equal((await run(submission(), deps({repo}))).action, "hold");
  }
  const membership = { state: "active", role: "admin", user: owner };
  assert.equal((await run(submission(), deps({ repo: org, membership }))).action, "approve");
});

test("unsafe sources, incomplete trees and invalid listings do not reach the model", async () => {
  for (const opts of [
    { extra: [{ path: "plugins/demo/link", type: "blob", mode: "120000" }] },
    { extra: [{ path: "plugins/demo/dependency", type: "commit", mode: "160000" }] },
    { files: { x: Buffer.from([0, 1, 2]) } }, { files: { "DEMO.png": image } },
    { files: { "payload.ts": "x".repeat(256 * 1024) } }, { truncated: true },
    { manifest: { marketplace: { free: false, category: "Free", overview: "Text" } } },
    { manifest: { marketplace: { free: true, category: "Free", overview: "https", cover: "../../x.png" } } },
    { manifest: { description: "δοκιμή" } }, { manifest: { version: "1.2.0" } },
    { manifest: { id: "marketplace" } }, { manifest: { build: [[""]] } },
  ]) {
    let called = false;
    const result = await run(submission(), deps(opts, () => { called = true; }));
    assert.equal(called, false);
    assert.equal(result.action, "hold");
  }
  for (const path of ["./demo", "/etc", "dir/../demo", ".GiT/hooks", "demo\n### Release tag\nfoo"]) {
    const options = deps();
    assert.equal((await run(submission(path), options)).action, "hold");
    assert.deepEqual(options.seen, []);
  }
});

test("updates skip branches, unrelated tags and previously reviewed versions", async () => {
  const state = await listed();
  const tags = [
    { name: "demo-v1.10.0", commit: { sha: next } },
    { name: "other-v9.0.0", commit: { sha: next } },
    { name: "demo-v1.0.0", commit: { sha: first } },
  ];
  const options = { ...deps({ tags }), now: "2026-12-29T00:00:00.000Z" };
  const plans = await inspectUpdates(state, options);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].action, "approve");
  assert.equal(plans[0].issue, 5);
  const newer = apply(state, plans);
  assert.equal(newer.entries[0].publishedAt, now);
  assert.equal(newer.entries[0].updatedAt, options.now);
  assert.equal(newer.entries[0].commit, next);
  assert.deepEqual(await inspectUpdates(newer, options), []);
  const changed = await inspectUpdates(state, deps({ tags, repo:{ ...metadata, id: 88 } }));
  assert.equal(changed[0].action, "hold");
  assert.deepEqual(apply(state, changed).entries, state.entries);
});

test("reports are scoped to an approved SHA and never depend on issue reactions", async () => {
  const state = await listed();
  const noisy = { ...report(), reactions: { "+1": 9999 } };
  assert.equal((await run(noisy, deps(), state)).action, "dismiss");
  assert.equal((await run(report(next), deps({}, malicious), state)).action, "hold");
  const seen = [];
  const plan = await run(report(), deps({}, (input) => {
    seen.push(input.evidence);
    return malicious(input);
  }), state);
  assert.equal(seen.length, 2);
  assert.match(seen[0], /file behavior/);
  assert.equal(seen[1], undefined);
  assert.equal(plan.action, "block");
  const blocked = apply(state, [plan]);
  assert.deepEqual(blocked.entries, []);
  assert.equal(blocked.blocked[0].commit, first);
  assert.equal((await run(submission(), deps(), blocked)).action, "hold");
  const tags = [{ name: "demo-v1.10.0", commit: { sha: next } }];
  const newer = apply(state, await inspectUpdates(state, deps({ tags })));
  const old = await run(report(), deps({}, malicious), newer);
  assert.equal(apply(newer, [old]).entries[0].commit, next);
});

test("unavailable, malformed, unsupported or conflicting findings leave the listing untouched", async () => {
  const state = await listed();
  let count = 0;
  for (const review of [() => null, () => { throw new Error("offline"); }, () => approve({commit: next}),
    input => ({ ...malicious(input), quote: "no such source code" }),
    input => count++ === 0 ? malicious(input) : approve(input),
    modelReviewer({})]) {
    const plan = await run(report(), deps({}, review), state);
    assert.equal(plan.action, "hold");
    assert.deepEqual(apply(state, [plan]), state);
  }
});

test("publication only changes fixed JSON paths on a new branch and pins the PR head", async () => {
  const plan = await run(submission());
  const calls = [];
  async function api(url, body, method) {
    calls.push([url, body, method]);
    if (url.endsWith("/git/trees")) return { sha: first };
    if (url.endsWith("/git/commits")) return { sha: next };
    if (url.endsWith("/pulls")) return { number: 10, head: { sha: next } };
    if (url.endsWith("/merge")) return { merged: true, sha: first };
    if (url.endsWith("/commits/" + first)) {
      const { commit_title, commit_message } = calls.find(([url]) => url.endsWith("/merge"))[1];
      return { sha: first, commit: { message: commit_title + "\n\n" + commit_message } };
    }
    return checksApi(url);
  }
  await publish(empty(), [plan], { api, base: first, run: "42-1" });
  const tree = calls.find(([url]) => url.endsWith("/git/trees"))[1].tree;
  assert.deepEqual(tree.map(t => t.path), ["marketplace/catalog.json", "marketplace/history.json"]);
  assert.equal(JSON.parse(tree[0].content).entries[0].commit, first);
  assert.equal(calls.find(([url]) => url.endsWith("/git/refs"))[1].ref, "refs/heads/marketplace/42-1");
  const [, merge, method] = calls.find(([url]) => url.endsWith("/merge"));
  assert.equal(merge.sha, next);
  assert.equal(merge.merge_method, "squash");
  assert.equal(method, "PUT");
  assert.equal(calls.some(([url]) => url.endsWith("/issues/5/comments")), true);

  await assert.rejects(publish(empty(), [plan], { api, base: next, run: "42-1" }));
  await assert.rejects(publish(empty(), [{...plan, issue: "../outside"}], { api, base: first, run:"42-1" }));
});

function checksApi(url, opts = {}) {
  if (url.endsWith("/branches/main")) return { protected: true, commit: { sha: first, commit: { tree: { sha: first } } },
    protection: { required_status_checks: { contexts: ["verify"] } } };
  if (url.includes("/check-runs?")) {
    const runs = (opts.jobs ?? ["verify", "relay-stack", "marketplace-checks"]).map(name => ({
      name, status: "completed", head_sha: next, conclusion: "success", app: { slug: "github-actions" }, ...opts.job,
    }));
    return { check_runs: runs, total_count: runs.length };
  }
  if (url.includes("/status?")) return { total_count: 0, statuses: [] };
  if (url.includes("/reviews?")) return opts.reviews ?? [];
  if (url.endsWith("/pulls/10")) return {
    state: "open", draft: false, base: { ref: "main", sha: first },
    head: { ref: "marketplace/42-1", sha: next, repo: { full_name: "gomsoon-org/gomsoon" } },
    comments: 0, review_comments: 0, requested_reviewers: [], requested_teams: [],
    mergeable: true, mergeable_state: "clean", ...opts.pr,
  };
  return {};
}

test("missing checks, failures, stale heads, reviews or comments leave the PR open", async () => {
  for (const options of [
    { jobs: ["verify"] }, { job: { conclusion: "failure" } }, { job: { status: "in_progress" } },
    { job: { head_sha: first } }, { job: { app: { slug: "other" } } }, { pr: { comments: 1 } },
    { pr: { review_comments: 1 } }, { reviews: [{ state: "CHANGES_REQUESTED" }] },
    { pr: { head: { sha: first } } }, { pr: { mergeable_state: "blocked" } }, { pr: { draft: true } },
  ]) {
    let merged = false;
    const api = async url => {
      if (url.endsWith("/merge")) merged = true;
      return checksApi(url, options);
    };
    await assert.rejects(mergeAfterChecks({ number: 10, branch: "marketplace/42-1", sha: next },
      { api, base: first, wait: async () => {} }));
    assert.equal(merged, false);
  }
});

test("a reviewer receives the exact snapshot only at the configured endpoint and truncation fails closed", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (url === "https://gomsoon.com/api/marketplace/review-slot") {
      assert.equal(request.headers.Authorization, "Bearer quota-fixture");
      assert.equal(request.body, "{}");
      return Response.json({ granted: true });
    }
    calls.push([url, request]);
    return Response.json({
      choices: [{
        finish_reason: calls.length === 1 ? "stop" : "length",
        message: { content: JSON.stringify(approve({ commit: first })) },
      }],
    });
  });
  const config = {
    MARKET_REVIEW_KEY: "fixture", MARKET_REVIEW_URL: "https://review.example.invalid/v1/chat/completions",
    MARKET_REVIEW_MODEL: "fixture", MARKET_QUOTA_KEY: "quota-fixture",
  };
  const review = modelReviewer(config);
  const plan = await run(submission(), deps({}, review));
  assert.equal(plan.action, "approve");
  const [url, request] = calls[0];
  assert.equal(url, config.MARKET_REVIEW_URL);
  assert.equal(request.redirect, "error");
  assert.equal(request.method, "POST");
  const payload = JSON.parse(request.body);
  assert.equal(payload.tools, undefined);
  assert.equal(payload.messages.length, 2);
  const [text, name, media] = payload.messages[1].content;
  assert.equal(JSON.parse(text.text).files["daemon.ts"], content);
  assert.equal(name.text, "demo.png");
  assert.equal(media.image_url.url, "data:image/png;base64," + image.toString("base64"));
  assert.equal((await run(submission(), deps({}, review))).action, "hold");
  assert.equal((await run(submission(), deps({}, modelReviewer({})))).action, "hold");
  assert.equal(calls.length, 2);
});

test("uncertain releases receive an issue label and no PR or automatic retry for the same revision", async () => {
  const state = await listed();
  const tags = [{ name: "demo-v1.10.0", commit: { sha: next } }];
  const options = deps({tags}, () => ({ decision: "hold", reason: "uncertain", commit: next }));
  const plans = await inspectUpdates(state, options);
  assert.equal(plans[0].action, "hold");
  const calls = [];
  await publish(state, plans, { api: async (url, data) => calls.push([url, data]) });
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /issues\/5\/comments$/);
  assert.match(calls[0][1].body, new RegExp("<!-- reviewed:" + next + " -->"));
  assert.match(calls[1][0], /issues\/5\/labels$/);
  assert.equal(calls[1][1].labels[0], "marketplace: needs review");
  assert.deepEqual(await inspectUpdates(state, { ...options, reviewed: async () => [next] }), []);
});

test("an ID cannot move after publication or a block, and a missing base tree prevents all writes", async () => {
  const state = await listed();
  const plan = await run(submission());
  const blocked = apply(state, [await run(report(), deps({}, malicious), state)]);
  const moved = { ...plan, entry: { ...plan.entry, path: "elsewhere", version: "1.1.0", commit: next, cover: undefined },
    row: { ...plan.row, path: "elsewhere", version: "1.1.0", commit: next } };
  assert.throws(() => apply(blocked, [moved]));
  const writes = [];
  const api = async (url, body) => {
    if (body) writes.push(url);
    return { protected: true, commit: { sha: first, commit: { tree: {} } },
      protection: { required_status_checks: { contexts: ["verify"] } } };
  };
  await assert.rejects(publish(empty(), [plan], { api, base: first, run: "1-1" }));
  assert.deepEqual(writes, []);
});

test("invalid Gomsoon ranges never reach review or replace an approved release", async () => {
  const state = await listed();
  const tags = [{ name: "demo-v1.10.0", commit: { sha: next } }];
  let calls = 0;
  for (const gomsoon of ["latest", " ", ">=01.0.0", ">=1.2.3 junk", ">=1.0.0 <0.5.0", "1.2.3 ||", 1, null]) {
    const options = deps({ tags, manifest: { requirements: { gomsoon } } }, input => {
      calls++;
      return approve(input);
    });
    const plans = await inspectUpdates(state, options);
    assert.equal(plans[0].action, "hold", String(gomsoon));
    assert.deepEqual(apply(state, plans), state);
  }
  assert.equal(calls, 0);
  for (const gomsoon of ["*", "0.1.0", "^1.2.3", "~0.3.2", ">= 1.2.3", ">=0.1.0 <2.0.0"]) {
    const plan = await run(submission(), deps({ manifest: { requirements: { gomsoon } } }));
    assert.equal(plan.action, "approve", gomsoon);
  }
});

test("all model calls including a second verdict must reserve their own slot", async t => {
  let slots = 0, calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "https://gomsoon.com/api/marketplace/review-slot") {
      slots++;
      return slots === 1 ? Response.json({ granted:true }) : new Response(null, { status:429 });
    }
    calls++;
    return Response.json({choices:[{finish_reason:"stop", message:{content:JSON.stringify(malicious({commit:first}))}}]});
  });
  const config = { MARKET_REVIEW_URL:"https://review.example.invalid", MARKET_REVIEW_MODEL:"fixture",
    MARKET_REVIEW_KEY:"fixture", MARKET_QUOTA_KEY:"quota" };
  const plan = await run(submission(), deps({},modelReviewer(config)));
  assert.equal(plan.action,"hold");
  assert.equal(plan.stage,"quota");
  assert.equal(calls,1);
  assert.equal(slots,2);
  await assert.rejects(modelReviewer({...config, MARKET_QUOTA_KEY:undefined})({ images:{} }));
  assert.equal(calls,1);
});
