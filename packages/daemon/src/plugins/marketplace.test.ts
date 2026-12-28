import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { MarketCatalog, MarketEntry } from "@gomsoon/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentToolRegistry } from "../agent-tools/registry.js";
import { PluginManager } from "./manager.js";
import { handlePluginApi } from "./routes.js";

let dir: string;
let repo: string;
let plugins: PluginManager;
let catalog: MarketCatalog;
let entry: MarketEntry;
let offline: boolean;
let rejectInstall: boolean;
const removed = vi.fn(async () => {});
const githubUrl = vi.fn(() => pathToFileURL(repo).href);
const posts: unknown[] = [];
const id = "counter";
const market = "/api/plugins/marketplace";
const api = (method: string, pathname: string, body = {}) =>
  handlePluginApi(plugins, method, pathname, async () => body);
const install = (fields = {}) => api("POST", market + "/install", { id, commit: entry.commit, turnOn: true, ...fields });

function git(...args: string[]) {
  return execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }).trim();
}

async function commit(version: string, build: string[][] = [], sourceText?: string) {
  const source = path.join(repo, entry.path);
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "gomsoon-plugin.json"), JSON.stringify({
    id, version, build, requirements: { gomsoon: ">=0.1.0" },
  }));
  await writeFile(path.join(source, "daemon.ts"), sourceText ?? `
    import { z } from "zod";
    export default (app) => app.tools.add({
      name: "count_items", description: "Count", input: z.object({}), run: () => 1,
    });
  `);
  git("add", ".");
  git("commit", "-qm", "feat: release " + version);
  return git("rev-parse", "HEAD");
}

async function start() {
  plugins = new PluginManager({
    dir: path.join(dir, "plugins"),
    appVersion: "0.1.0",
    registry: new AgentToolRegistry({ approve: async () => true }),
    env: process.env,
    agentFor: () => null,
    onSdk: async () => null,
    onPublish: () => {},
    onChange: () => {},
    onRemoved: removed,
    githubUrl,
    marketplaceFetch: async (url, init) => {
      expect(url).toBe("https://gomsoon.com/api/marketplace");
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        if (rejectInstall) return Response.json(catalog, { status: 409 });
      }
      if (offline) throw new Error("Offline");
      return Response.json(catalog);
    },
  });
  await plugins.start();
}

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  removed.mockClear();
  githubUrl.mockClear();
  posts.length = 0;
  offline = false;
  rejectInstall = false;
  dir = await mkdtemp(path.join(tmpdir(), "gomsoon-marketplace-"));
  repo = path.join(dir, "repo");
  await mkdir(repo);
  git("init", "-q", "-b", "main");
  entry = {
    id, name: "Counter", author: "example", repository: "example/plugins", path: "examples/counter",
    version: "1.0.0", commit: "", description: "Count items", category: "Productivity", overview: "Counts items.",
    build: [], screenshots: [], publishedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { week: 1, month: 1, all: 1, previousWeek: 0 },
  };
  catalog = { entries: [entry], blocked: [] };
  await start();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await plugins.close();
  await rm(dir, { recursive: true, force: true });
});

describe("marketplace plugins", () => {
  it("installs just the approved subfolder at the shown commit, even after HEAD moves", async () => {
    entry.build = [["node", "-e", "require('fs').writeFileSync('built', 'yes')"]];
    entry.commit = await commit(entry.version, entry.build);
    const head = await commit("2.0.0");
    expect(await api("GET", market)).toMatchObject({ status: 200, body: catalog });
    expect(await install({ commit: head })).toMatchObject({ status: 409 });
    expect(await install()).toMatchObject({ status: 201, body: { plugin: {
      id, status: "running", tools: ["count_items"], revision: { commit: entry.commit },
      source: { kind: "github", repository: entry.repository }, marketplace: { path: entry.path, autoUpdate: false },
    } } });
    expect(await readFile(path.join(plugins.store.get(id)!.directory, "built"), "utf8")).toBe("yes");
    expect(posts).toEqual([{ id, commit: head }, { id, commit: entry.commit }]);
    expect(await plugins.checkUpdate(id)).toMatchObject({ latest: null });
    entry.commit = head;
    entry.version = "2.0.0";
    entry.build = [];
    expect((await plugins.checkUpdate(id)).latest?.commit).toBe(head);
    catalog.entries = [];
    await expect(plugins.applyUpdate(id, head)).rejects.toThrow(/marketplace/i);
    catalog.entries = [entry];
    expect(await plugins.applyUpdate(id, head)).toMatchObject({ status: "running", version: "2.0.0" });
    expect(posts).toHaveLength(2);
  });

  it.each(["id", "version", "build"])("checks the approved %s before running any setup", async (field) => {
    const marker = path.join(dir, "ran");
    entry.build = [["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`]];
    entry.commit = await commit(entry.version, entry.build);
    if (field === "id") entry.id = "other";
    if (field === "version") entry.version = "2.0.0";
    if (field === "build") entry.build = [];
    expect((await install({ id: entry.id }))?.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(marker)).toBe(false);
    expect(posts).toEqual([{ id: entry.id, commit: entry.commit }]);
    expect(plugins.list().plugins).toEqual([]);
  });

  it("does not follow a symlink in the approved folder path or move its target", async () => {
    await commit(entry.version);
    await symlink(path.join(repo, "examples"), path.join(repo, "link"));
    git("add", ".");
    git("commit", "-qm", "test: add link");
    entry.commit = git("rev-parse", "HEAD");
    entry.path = "link/counter";
    expect((await install())?.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(path.join(repo, "examples/counter/daemon.ts"))).toBe(true);
  });

  it("will not retry a failed install request or use a cached approval", async () => {
    entry.commit = await commit(entry.version);
    expect((await api("GET", market))?.status).toBe(200);
    offline = true;
    expect((await install())?.status).toBe(409);
    expect(posts).toEqual([{ id, commit: entry.commit }]);
    expect(plugins.list().plugins).toEqual([]);
  });

  it("stops setup when approval is withdrawn during a build", async () => {
    const marker = path.join(dir, "building");
    entry.build = [["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes');setTimeout(()=>{},60000)`]];
    entry.commit = await commit(entry.version, entry.build);
    const installing = install();
    await expect.poll(() => existsSync(marker)).toBe(true);
    catalog.blocked = [{ id, commit: entry.commit, reason: "Withdrawn" }];
    catalog.entries = [];
    await api("GET", market);
    expect((await installing)?.status).toBeGreaterThanOrEqual(400);
    expect(plugins.list().plugins).toEqual([]);
  });

  it("restores the working release if a new commit is blocked while starting", async () => {
    entry.commit = await commit(entry.version);
    const first = entry.commit;
    expect((await install())?.status).toBe(201);
    entry.version = "2.0.0";
    entry.commit = await commit(entry.version, [], "export default () => new Promise(() => {});");
    await plugins.checkUpdate(id);
    const applying = expect(plugins.applyUpdate(id, entry.commit)).rejects.toThrow();
    await expect.poll(() => plugins.logs(id).filter(item => item.text === "Starting").length).toBe(2);
    catalog.blocked = [{ id, commit: entry.commit, reason: "Withdrawn" }];
    catalog.entries = [];
    await api("GET", market);
    await applying;
    expect(plugins.get(id)).toMatchObject({ status: "running", tools: ["count_items"], revision: { commit: first } });
  });

  it("stops a blocked release, keeps its data and refuses restarts even offline", async () => {
    entry.path = "";
    entry.commit = await commit(entry.version);
    expect((await install())?.status).toBe(201);
    const data = path.join(dir, "plugins/data", id);
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, "note"), "keep me");
    catalog.blocked = [{ id, commit: entry.commit, reason: "Unsafe release" }];
    catalog.entries = [];
    rejectInstall = true;
    expect((await install())?.status).toBe(409);
    expect(plugins.get(id)).toMatchObject({ status: "failed", tools: [], error: expect.stringContaining("Unsafe release") });
    await expect(plugins.reload(id)).rejects.toThrow(/blocked/i);
    await plugins.setPluginEnabled(id, false);
    await expect(plugins.setPluginEnabled(id, true)).rejects.toThrow(/blocked/i);
    await plugins.close();
    offline = true;
    await start();
    await expect(plugins.setPluginEnabled(id, true)).rejects.toThrow(/blocked/i);
    expect(plugins.logs(id).some((item) => item.text === "Starting")).toBe(false);
    expect(await readFile(path.join(data, "note"), "utf8")).toBe("keep me");
    expect(removed).not.toHaveBeenCalled();
    offline = false;
    entry.version = "2.0.0";
    entry.commit = await commit(entry.version);
    catalog.entries = [entry];
    await plugins.checkUpdate(id);
    await plugins.applyUpdate(id, entry.commit);
    expect((await plugins.setPluginEnabled(id, true)).status).toBe("running");
  });

  it("checks blocks before startup and keeps unblocked installations usable offline", async () => {
    entry.commit = await commit(entry.version);
    expect((await install())?.status).toBe(201);
    await plugins.close();
    offline = true;
    await start();
    expect(plugins.get(id).status).toBe("running");
    await expect(plugins.checkUpdate(id)).rejects.toThrow(/marketplace/i);
    await plugins.close();
    offline = false;
    catalog.entries = [];
    catalog.blocked = [{ id, commit: entry.commit, reason: "Unsafe release" }];
    await start();
    expect(plugins.logs(id).some((item) => item.text === "Starting")).toBe(false);
    expect(plugins.get(id).status).toBe("failed");
    // An older catalog response cannot undo the confirmed block.
    catalog.entries = [entry];
    catalog.blocked = [];
    expect((await api("GET", market))?.body).toMatchObject({ entries: [] });
    await expect(plugins.reload(id)).rejects.toThrow(/blocked/i);
    await plugins.setEnabled(false);
    await plugins.setEnabled(true);
    expect(plugins.get(id).status).toBe("failed");
    expect(plugins.logs(id).some((item) => item.text === "Starting")).toBe(false);
  });

  it("does not set up updates for a disabled plugin or a manual install", async () => {
    entry.commit = await commit(entry.version);
    const first = entry.commit;
    expect((await install({ autoUpdate: true }))?.status).toBe(201);
    await plugins.setPluginEnabled(id, false);
    await plugins.close();
    entry.version = "2.0.0";
    entry.commit = await commit(entry.version);
    await start();
    expect(plugins.get(id)).toMatchObject({ status: "disabled", revision: { commit: first } });
    await plugins.setAutoUpdate(id, false);
    await plugins.setPluginEnabled(id, true);
    await plugins.close();
    await start();
    expect(plugins.get(id)).toMatchObject({ status: "running", marketplace: { autoUpdate: false }, revision: { commit: first } });
  });

  it.each(["1.9.0", "1.10.0"])("skips a stale %s release after a restart, even with a different commit", async version => {
    entry.version = "1.8.0";
    entry.commit = await commit(entry.version);
    expect((await install({ autoUpdate: true }))?.status).toBe(201);
    entry.version = "1.10.0";
    entry.commit = await commit(entry.version);
    const installed = entry.commit;
    expect((await plugins.checkUpdate(id)).latest?.commit).toBe(installed);
    await plugins.applyUpdate(id, installed);
    await plugins.close();

    const marker = path.join(dir, "stale-setup");
    entry.build = [["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`]];
    entry.version = version;
    entry.commit = await commit(version, entry.build);
    githubUrl.mockClear();
    await start();
    expect(githubUrl).not.toHaveBeenCalled();
    expect(await plugins.checkUpdate(id)).toMatchObject({ current: { commit: installed }, latest: null });
    expect(githubUrl).not.toHaveBeenCalled();
    await expect(plugins.applyUpdate(id, entry.commit)).rejects.toThrow(/Check for updates/);
    expect(existsSync(marker)).toBe(false);
    expect(plugins.get(id)).toMatchObject({ version: "1.10.0", status: "running" });
  });

  it("rechecks semver before setup when a shown release changes to an older version", async () => {
    entry.version = "1.10.0";
    entry.commit = await commit(entry.version);
    expect((await install())?.status).toBe(201);
    const marker = path.join(dir, "stale-setup");
    entry.build = [["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`]];
    entry.commit = await commit("1.9.0", entry.build);
    entry.version = "1.11.0";
    expect((await plugins.checkUpdate(id)).latest?.commit).toBe(entry.commit);
    entry.version = "1.9.0";
    await expect(plugins.applyUpdate(id, entry.commit)).rejects.toThrow(/newer/i);
    expect(existsSync(marker)).toBe(false);
    expect(plugins.get(id)).toMatchObject({ version: "1.10.0", status: "running" });
  });

  it("persists the auto-update choice and polls only for approved versions of this source", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    entry.commit = await commit(entry.version);
    expect((await install())?.status).toBe(201);
    expect((await api("PUT", market + "/auto-update", { id, autoUpdate: true }))?.status).toBe(200);
    await plugins.close();
    await start();
    expect(plugins.get(id).marketplace?.autoUpdate).toBe(true);
    entry.commit = await commit("2.0.0");
    entry.version = "2.0.0";
    entry.repository = "example/other";
    await expect(plugins.checkUpdate(id)).rejects.toThrow(/marketplace/i);
    entry.repository = "example/plugins";
    entry.path = "examples/another";
    await expect(plugins.checkUpdate(id)).rejects.toThrow(/marketplace/i);
    entry.path = "examples/counter";
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await expect.poll(() => plugins.get(id).revision?.commit).toBe(entry.commit);
    expect(posts).toHaveLength(1);
    catalog.blocked = [{ id, commit: entry.commit, reason: "Unsafe release" }];
    catalog.entries = [];
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await expect.poll(() => plugins.get(id).status).toBe("failed");
  });
});
