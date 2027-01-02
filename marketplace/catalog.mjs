/** Data accepted by the publisher. This file has no runtime package dependencies. */
import { readFile } from "node:fs/promises";

export const target = "gomsoon-org/gomsoon";
export const hex = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const number = value => Number.isSafeInteger(value) && value > 0;
export const pluginId = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) &&
  value !== "marketplace";
export const relative = path => typeof path === "string" && path.length <= 512 &&
  path.split("/").every(p => /^[a-zA-Z0-9_.-]+$/.test(p) && ![".", "..", ".git"].includes(p.toLowerCase()));
export const repoName = name => relative(name) && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]+$/.test(name);
export const version = value => typeof value === "string" &&
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value);
export function newer(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
export function check(condition) {
  if (!condition) throw new Error("Marketplace checks did not pass");
}
export const reasons = {
  "unauthorized-data": "The plugin sends private data without permission.",
  "unauthorized-changes": "The plugin changes files or system settings without permission.",
  "hidden-code": "The plugin downloads or runs concealed, harmful code.",
};
const text = (s, max) => typeof s === "string" && s.trim() && s.length <= max && !s.includes("\0");
const english = (s, max) => text(s, max) && /[a-z]/i.test(s) && !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(s);
const same = (a, b) => a.id === b.id && a.commit === b.commit;
const source = (a, b) => a.repository === b.repository && a.path === b.path;
const date = value => new Date(value).toISOString() === value;

export function checkEntry(entry) {
  const { id, commit, repository, path, author, version: v, screenshots, build, cover, permissions } = entry;
  check(pluginId(id) && hex(commit) && repoName(repository) && (path === "" || relative(path)));
  check(author === repository.split("/")[0] && version(v) && date(entry.publishedAt) && date(entry.updatedAt));
  check(english(entry.name, 128) && english(entry.description, 512) && english(entry.category, 64) &&
    english(entry.overview, 12000));
  check(permissions === undefined || (Array.isArray(permissions) && permissions.length <= 20 &&
    permissions.every(p => english(p, 128))));
  check(Array.isArray(screenshots) && screenshots.length <= 10);
  const prefix = `https://raw.githubusercontent.com/${repository}/${commit}/${path ? path + "/" : ""}`;
  for (const url of cover === undefined ? screenshots : [...screenshots, cover]) {
    check(text(url, 2048) && url.startsWith(prefix) && relative(url.slice(prefix.length)));
  }
  check(Array.isArray(build) && build.length <= 32 && build.every(cmd =>
    Array.isArray(cmd) && cmd.length > 0 && cmd.length <= 64 && text(cmd[0], 2048) &&
    cmd.every(p => typeof p === "string" && p.length <= 2048 && !p.includes("\0"))));
  check(!("counts" in entry));
}

export function validate({ entries, blocked, history }) {
  check(Array.isArray(entries) && Array.isArray(blocked) && Array.isArray(history));
  const last = new Map();
  const ids = new Set();
  for (const row of history) {
    check(pluginId(row.id) && repoName(row.repository) && hex(row.commit) && number(row.issue) &&
      number(row.ownerId) && number(row.repositoryId) && (row.path === "" || relative(row.path)) &&
      version(row.version) && ["v", row.id + "-v"].includes(row.prefix) && date(row.publishedAt));
    const previous = last.get(row.id);
    if (previous) check(source(previous, row) && previous.ownerId === row.ownerId &&
      previous.repositoryId === row.repositoryId && previous.prefix === row.prefix &&
      previous.publishedAt === row.publishedAt && newer(row.version, previous.version) > 0);
    else check(![...last.values()].some(other => source(other, row)));
    last.set(row.id, row);
  }
  for (const block of blocked) check(pluginId(block.id) && hex(block.commit) && text(block.reason, 1024));
  for (const entry of entries) {
    checkEntry(entry);
    const row = last.get(entry.id);
    check(row && same(entry, row) && source(entry, row) && row.version === entry.version &&
      entry.publishedAt === row.publishedAt && !ids.has(entry.id) && !blocked.some(b => same(b, entry)));
    ids.add(entry.id);
  }
}

export async function load() {
  const json = async name => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
  const state = { ...await json("./catalog.json"), history: await json("./history.json") };
  validate(state);
  return state;
}

/** A decision can add one release or block one exact revision. History retains prior owners. */
export function apply(state, plans) {
  const result = structuredClone(state);
  for (const { action, issue, entry, row, reason, id, commit } of plans) {
    check(number(issue));
    if (action === "approve") {
      check(row.issue === issue && same(entry, row) && !result.blocked.some(b => same(b, entry)));
      result.history.push(row);
      result.entries = result.entries.filter(e => e.id !== entry.id).concat(entry);
    } else if (action === "block") {
      check(Object.hasOwn(reasons, reason) && pluginId(id) && hex(commit));
      const block = { id, commit, reason: reasons[reason] };
      if (!result.blocked.some(b => same(b, block))) result.blocked.push(block);
      result.entries = result.entries.filter(e => !same(e, block));
    } else check(["hold", "reject", "dismiss"].includes(action));
  }
  validate(result);
  return result;
}
