import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemovingFolders } from "../worktrees/removing.js";
import { AgentToolRegistry } from "../agent-tools/registry.js";
import { PluginManager, type PluginManagerOptions } from "./manager.js";
import { PluginProcess } from "./process.js";

const AGENT = { id: "chat-1", workspaceId: "w1", directory: "/tmp", provider: "claude", title: "T" };
const CONTEXT = { callerSessionId: "chat-1", provider: "claude", mode: "auto" } as const;
let root: string;
let managers: PluginManager[];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gomsoon-plugin-manager-"));
  managers = [];
});

afterEach(async () => {
  await Promise.all(managers.map((manager) => manager.close()));
  await rm(root, { recursive: true, force: true });
});

function toolSource(tool: string, extra = "") {
  return `
    import { z } from "zod";
    export default (gomsoon) => {
      ${extra}
      gomsoon.tools.add({
        name: ${JSON.stringify(tool)},
        description: "Says hello",
        access: "read",
        input: z.object({ who: z.string() }),
        run: ({ who }) => "hello " + who,
      });
    };
  `;
}

async function folder(id: string, source = toolSource(`${id.replace(/-/g, "_")}_hello`), manifest: object = {}) {
  const dir = path.join(root, "src", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "gomsoon-plugin.json"),
    JSON.stringify({ id, name: `Plugin ${id}`, requirements: { gomsoon: ">=0.1.0" }, ...manifest }),
  );
  await writeFile(path.join(dir, "daemon.ts"), source);
  return dir;
}

function manager(extra: Partial<PluginManagerOptions> = {}) {
  const registry = new AgentToolRegistry({ approve: async () => true });
  const changes: number[] = [];
  const removed: string[] = [];
  const created = new PluginManager({
    dir: path.join(root, "home", "plugins"),
    appVersion: "0.1.0",
    registry,
    env: process.env,
    agentFor: () => AGENT,
    onSdk: async () => null,
    onPublish: () => {},
    onChange: () => changes.push(1),
    onRemoved: async (id) => void removed.push(id),
    timing: { stopStepMs: 200 },
    ...extra,
  });
  managers.push(created);
  return { manager: created, registry, changes, removed };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

async function repository(id: string, build?: string[][]) {
  const dir = await folder(id, undefined, build ? { build } : {});
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "feat: first");
  return dir;
}

describe("plugin manager", () => {
  it("installs a folder but runs nothing while plugins are off", async () => {
    const { manager: plugins, registry } = manager();
    await plugins.start();
    const summary = await plugins.install(await folder("greeter"));
    expect(summary).toMatchObject({ id: "greeter", name: "Plugin greeter", status: "off", enabled: true });
    expect(registry.has("greeter_hello")).toBe(false);
  });

  it("tracks plugin work until the host replies and rejects calls during archival", async () => {
    const folders = new RemovingFolders();
    const { manager: plugins, registry } = manager({ beginTool: (cwd) => folders.beginTool(cwd) });
    await plugins.start();
    const delayed = toolSource("greet").replace('run: ({ who }) => "hello " + who',
      'run: async ({ who }) => { await new Promise(r => setTimeout(r, 150)); return who; }');
    await plugins.install(await folder("greeter", delayed), true);
    const result = registry.call("greet", { who: "Ann" }, CONTEXT);
    await vi.waitFor(() => expect(folders.hasToolIn(AGENT.directory)).toBe(true));
    await expect(result).resolves.toBe("Ann");
    expect(folders.hasToolIn(AGENT.directory)).toBe(false);
    const release = folders.hold(AGENT.directory);
    await expect(registry.call("greet", { who: "Ann" }, CONTEXT)).rejects.toThrow(/archived/);
    release();
    await expect(registry.call("greet", { who: "Ann" }, CONTEXT)).resolves.toBe("Ann");
  });

  it("runs an installed plugin when plugins are turned on, and gives agents its tools", async () => {
    const { manager: plugins, registry } = manager();
    await plugins.start();
    await plugins.install(await folder("greeter"), true);
    expect(plugins.get("greeter")).toMatchObject({ status: "running", tools: ["greeter_hello"] });
    await expect(registry.call("greeter_hello", { who: "Ann" }, CONTEXT)).resolves.toBe("hello Ann");

    await plugins.setPluginEnabled("greeter", false);
    expect(plugins.get("greeter")).toMatchObject({ status: "disabled", tools: [] });
    expect(registry.has("greeter_hello")).toBe(false);

    await plugins.setPluginEnabled("greeter", true);
    await plugins.setEnabled(false);
    expect(plugins.get("greeter").status).toBe("off");
    expect(registry.has("greeter_hello")).toBe(false);
  });

  it("starts enabled plugins again after a restart", async () => {
    const first = manager();
    await first.manager.start();
    await first.manager.install(await folder("greeter"), true);
    await first.manager.close();

    const second = manager();
    await second.manager.start();
    await expect.poll(() => second.manager.get("greeter").status).toBe("running");
    expect(second.registry.has("greeter_hello")).toBe(true);
  });

  it("fails a plugin whose tool name is taken, naming both", async () => {
    const { manager: plugins, registry } = manager();
    registry.register({ name: "list_agents", description: "x", inputSchema: {}, handler: () => null });
    await plugins.start();
    await plugins.setEnabled(true);
    await plugins.install(await folder("first", toolSource("shared_tool")));
    await plugins.install(await folder("second", toolSource("shared_tool")));
    expect(plugins.get("second")).toMatchObject({
      status: "failed",
      error: "The tool shared_tool is given by both first and second",
    });
    await plugins.install(await folder("third", toolSource("list_agents")));
    expect(plugins.get("third").error).toBe("The tool list_agents is one of Gomsoon's own");
    expect(plugins.get("first").status).toBe("running");
  });

  it("records a plugin that fails to load, and a plugin that crashes later", async () => {
    const { manager: plugins, registry } = manager();
    await plugins.start();
    await plugins.setEnabled(true);
    await plugins.install(await folder("broken", "export default () => { throw new Error('bad key'); };"));
    expect(plugins.get("broken")).toMatchObject({ status: "failed", error: "bad key" });
    expect(plugins.logs("broken").some((entry) => entry.text.includes("bad key"))).toBe(true);

    await plugins.install(
      await folder(
        "crashy",
        toolSource("crash_now", "").replace('run: ({ who }) => "hello " + who', "run: () => process.exit(2)"),
      ),
    );
    await expect(registry.call("crash_now", { who: "x" }, CONTEXT)).rejects.toThrow();
    await expect.poll(() => plugins.get("crashy").status).toBe("failed");
    expect(registry.has("crash_now")).toBe(false);
  });

  it("refuses a plugin for another Gomsoon version", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    await expect(plugins.install(await folder("future", undefined, { requirements: { gomsoon: ">=9.0.0" } }))).rejects.toThrow(
      "Needs Gomsoon 9.0.0 or newer. This Mac runs 0.1.0.",
    );
    expect(plugins.list().plugins).toEqual([]);
  });

  it("installs a GitHub plugin at a commit, builds it, and keeps that commit until an update is applied", async () => {
    const repo = await repository("from-git", [["node", "-e", "require('fs').writeFileSync('built.txt', 'yes')"]]);
    const first = git(repo, "rev-parse", "HEAD");
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    const summary = await plugins.install("someone/from-git", true);
    expect(summary).toMatchObject({
      status: "running",
      source: { kind: "github", repository: "someone/from-git" },
      revision: { commit: first, subject: "feat: first" },
    });
    const installedDir = path.join(root, "home", "plugins", "installed", "from-git", first);
    expect(await readFile(path.join(installedDir, "built.txt"), "utf8")).toBe("yes");

    await writeFile(path.join(repo, "daemon.ts"), toolSource("from_git_hello_v2"));
    git(repo, "commit", "-q", "-am", "feat: second");
    const second = git(repo, "rev-parse", "HEAD");
    const check = await plugins.checkUpdate("from-git");
    expect(check).toMatchObject({ current: { commit: first }, latest: { commit: second, subject: "feat: second" } });
    expect(plugins.get("from-git").revision?.commit).toBe(first);

    await plugins.applyUpdate("from-git", second);
    expect(plugins.get("from-git")).toMatchObject({ revision: { commit: second }, tools: ["from_git_hello_v2"] });
    expect(existsSync(installedDir)).toBe(false);
  });

  it("keeps the installed commit when an update fails to build", async () => {
    const repo = await repository("fragile");
    const first = git(repo, "rev-parse", "HEAD");
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await plugins.install("someone/fragile", true);
    const manifest = JSON.parse(await readFile(path.join(repo, "gomsoon-plugin.json"), "utf8"));
    await writeFile(
      path.join(repo, "gomsoon-plugin.json"),
      JSON.stringify({ ...manifest, build: [["node", "-e", "process.exit(1)"]] }),
    );
    git(repo, "commit", "-q", "-am", "build: break the build");
    await plugins.checkUpdate("fragile");
    await expect(plugins.applyUpdate("fragile", git(repo, "rev-parse", "HEAD"))).rejects.toThrow(/build command/);
    expect(plugins.get("fragile")).toMatchObject({ status: "running", revision: { commit: first } });
  });

  it("removes a plugin with its download and data, but leaves a local folder", async () => {
    const repo = await repository("downloaded");
    const { manager: plugins, removed } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await plugins.install("someone/downloaded", true);
    const local = await folder("local");
    await plugins.install(local);
    await plugins.remove("downloaded");
    await plugins.remove("local");
    expect(removed).toEqual(["downloaded", "local"]);
    expect(existsSync(path.join(root, "home", "plugins", "installed", "downloaded"))).toBe(false);
    expect(existsSync(path.join(local, "daemon.ts"))).toBe(true);
    expect(plugins.list().plugins).toEqual([]);
    expect(() => plugins.get("local")).toThrow("No plugin named local is installed");
  });

  it("tells the apps a plugin is gone even when what it left cannot be cleared", async () => {
    const { manager: plugins, changes } = manager({
      onRemoved: async () => {
        throw new Error("cannot delete");
      },
    });
    await plugins.start();
    await plugins.install(await folder("leftover"));
    const before = changes.length;
    await expect(plugins.remove("leftover")).rejects.toThrow("cannot delete");
    expect(changes.length).toBeGreaterThan(before);
    expect(plugins.list().plugins).toEqual([]);
  });

  it("keeps at most one process per plugin, with tools exactly while it runs, whatever the order of changes", async () => {
    const { manager: plugins, registry } = manager();
    await plugins.start();
    await plugins.setEnabled(true);
    await plugins.install(await folder("busy"));
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const steps = [
      () => plugins.setPluginEnabled("busy", true),
      () => plugins.setPluginEnabled("busy", false),
      () => plugins.reload("busy").catch(() => null),
      () => plugins.setEnabled(random() < 0.7),
    ];
    for (let round = 0; round < 4; round++) {
      await Promise.all(Array.from({ length: 5 }, () => steps[Math.floor(random() * steps.length)]!()));
      const summary = plugins.get("busy");
      expect(registry.has("busy_hello")).toBe(summary.status === "running");
      expect(summary.tools.length > 0).toBe(summary.status === "running");
      expect(PluginProcess.alive).toBe(summary.status === "running" ? 1 : 0);
    }
  }, 30_000);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function written(file: string): Promise<number> {
  for (let tries = 0; tries < 200; tries++) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${file} was never written`);
}

describe("plugin manager, when things go wrong", () => {
  /** A plugin whose tool makes it exit and leave a child behind that does not mind SIGTERM. */
  async function leaving() {
    const pidFile = path.join(root, "child.pid");
    const dir = await folder(
      "leaver",
      `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "leave", description: "d", input: z.object({}), run: () => {
          const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
          setTimeout(() => { writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.exit(1); }, 300);
          return "ok";
        } });
      };
    `,
    );
    const made = manager({ timing: { stopStepMs: 1_000 } });
    await made.manager.start();
    await made.manager.install(dir, true);
    await made.registry.call("leave", {}, CONTEXT);
    const child = await written(pidFile);
    while (made.manager.get("leaver").status !== "failed") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { ...made, child };
  }

  it("waits for what a crashed plugin left behind before it starts it again", async () => {
    const { manager: plugins, child } = await leaving();
    await plugins.reload("leaver");
    expect(alive(child)).toBe(false);
  });

  it("waits for what a crashed plugin left behind before it says it is off", async () => {
    const { manager: plugins, child } = await leaving();
    await plugins.setPluginEnabled("leaver", false);
    expect(alive(child)).toBe(false);
  });

  it("turns a plugin off at once while it is still loading", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    const installing = plugins.install(await folder("slow", "export default () => new Promise(() => {});"), true);
    while (PluginProcess.alive === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    await plugins.setPluginEnabled("slow", false);
    await installing;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(plugins.get("slow")).toMatchObject({ status: "disabled", error: null });
    expect(PluginProcess.alive).toBe(0);
  }, 40_000);

  it("does not start a new copy when it is turned off while the old one stops", async () => {
    const { manager: plugins } = manager({ timing: { stopStepMs: 1_000 } });
    await plugins.start();
    await plugins.install(
      await folder("lingering", "export default () => () => new Promise((done) => setTimeout(done, 600));"),
      true,
    );
    const reloading = plugins.reload("lingering");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await plugins.setPluginEnabled("lingering", false);
    await reloading;
    expect(plugins.logs("lingering").filter((entry) => entry.text === "Starting")).toHaveLength(1);
  });

  it("stops a build command when the daemon closes", async () => {
    const pidFile = path.join(root, "build.pid");
    const repo = await repository("builder", [
      ["node", "-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`],
    ]);
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    const installing = plugins.install("someone/builder", true).catch((error: Error) => error);
    const pid = await written(pidFile);
    await plugins.close();
    await installing;
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("says why a first install failed to build", async () => {
    const repo = await repository("broken-build", [["node", "-e", "console.error('no lock file'); process.exit(1)"]]);
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await expect(plugins.install("someone/broken-build", true)).rejects.toThrow(/no lock file/);
  });

  it("installs one of two plugins that claim the same id", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    const first = await folder("twin");
    const second = path.join(root, "other", "twin");
    await cp(first, second, { recursive: true });
    const results = await Promise.allSettled([plugins.install(first), plugins.install(second)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  async function updatable(id: string) {
    const repo = await repository(id);
    const made = manager({ githubUrl: () => pathToFileURL(repo).href });
    await made.manager.start();
    await made.manager.install(`someone/${id}`, true);
    const first = git(repo, "rev-parse", "HEAD");
    const commit = async (file: string, text: string) => {
      await writeFile(path.join(repo, file), text);
      git(repo, "commit", "-q", "-am", "feat: next");
      return git(repo, "rev-parse", "HEAD");
    };
    return { ...made, repo, first, commit };
  }

  it("keeps the installed commit when the new one does not compile", async () => {
    const { manager: plugins, first, commit } = await updatable("typo");
    const next = await commit("daemon.ts", "export default (");
    await plugins.checkUpdate("typo");
    await expect(plugins.applyUpdate("typo", next)).rejects.toThrow(/daemon\.ts/);
    expect(plugins.get("typo")).toMatchObject({ status: "running", revision: { commit: first } });
  });

  it("runs the old commit again when an update cannot be saved", async () => {
    const { manager: plugins, first, commit } = await updatable("unsaved");
    const next = await commit("daemon.ts", toolSource("unsaved_next"));
    await plugins.checkUpdate("unsaved");
    vi.spyOn(plugins.store, "put").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.applyUpdate("unsaved", next)).rejects.toThrow("the disk is full");
    expect(plugins.get("unsaved")).toMatchObject({
      status: "running",
      revision: { commit: first },
      tools: ["unsaved_hello"],
    });
  });

  it("drops an update for an installation that was replaced while it downloaded", async () => {
    const { manager: plugins, repo } = await updatable("swapped");
    const manifest = JSON.parse(await readFile(path.join(repo, "gomsoon-plugin.json"), "utf8"));
    await writeFile(
      path.join(repo, "gomsoon-plugin.json"),
      JSON.stringify({ ...manifest, build: [["node", "-e", "setTimeout(() => {}, 1500)"]] }),
    );
    git(repo, "commit", "-q", "-am", "build: slow");
    await plugins.checkUpdate("swapped");
    const update = plugins.applyUpdate("swapped", git(repo, "rev-parse", "HEAD"));
    const refused = expect(update).rejects.toThrow(/changed while/);
    await plugins.remove("swapped");
    await plugins.install(await folder("swapped"));
    await refused;
    expect(plugins.get("swapped")).toMatchObject({ status: "running", source: { kind: "folder" } });
  }, 20_000);

  it("shows the new version after an update while it is turned off", async () => {
    const { manager: plugins, repo, commit } = await updatable("renamed");
    await plugins.setPluginEnabled("renamed", false);
    const manifest = JSON.parse(await readFile(path.join(repo, "gomsoon-plugin.json"), "utf8"));
    const next = await commit("gomsoon-plugin.json", JSON.stringify({ ...manifest, version: "2.0.0" }));
    await plugins.checkUpdate("renamed");
    await expect(plugins.applyUpdate("renamed", next)).resolves.toMatchObject({ version: "2.0.0" });
  });
});

describe("plugin manager, under attack and bad luck", () => {
  it("stops a plugin that is turned off even when that cannot be saved", async () => {
    const { manager: plugins, registry } = manager();
    await plugins.start();
    await plugins.install(await folder("stubborn"), true);
    const put = vi.spyOn(plugins.store, "put").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.setPluginEnabled("stubborn", false)).rejects.toThrow("the disk is full");
    expect(registry.has("stubborn_hello")).toBe(false);
    expect(PluginProcess.alive).toBe(0);
    put.mockRestore();

    await plugins.setPluginEnabled("stubborn", true);
    vi.spyOn(plugins.store, "setEnabled").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.setEnabled(false)).rejects.toThrow("the disk is full");
    expect(PluginProcess.alive).toBe(0);
  });

  it("keeps the installed list when old downloads cannot be deleted", async () => {
    const first = manager();
    await first.manager.start();
    await first.manager.install(await folder("greeter"), true);
    await first.manager.close();
    const stuck = path.join(root, "home", "plugins", "staging", "stuck");
    await mkdir(stuck, { recursive: true });
    await writeFile(path.join(stuck, "file"), "x");
    await chmod(stuck, 0o500);
    try {
      const { manager: plugins } = manager();
      await plugins.start();
      expect(plugins.list().plugins.map((plugin) => plugin.id)).toEqual(["greeter"]);
    } finally {
      await chmod(stuck, 0o700);
    }
  });

  it("says that the list is damaged instead of showing none", async () => {
    await mkdir(path.join(root, "home", "plugins"), { recursive: true });
    await writeFile(path.join(root, "home", "plugins", "installed.json"), "{");
    const { manager: plugins } = manager();
    await expect(plugins.start()).rejects.toThrow(/damaged/);
    expect(() => plugins.list()).toThrow(/damaged/);
  });

  it("leaves plugins off when they are turned off during a slow install", async () => {
    const repo = await repository("slow-build", [["node", "-e", "setTimeout(() => {}, 1500)"]]);
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await plugins.setEnabled(true);
    const installing = plugins.install("someone/slow-build", true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await plugins.setEnabled(false);
    await installing;
    expect(plugins.list().enabled).toBe(false);
    expect(PluginProcess.alive).toBe(0);
  }, 20_000);

  it("refuses a second install of an id before running its build", async () => {
    const ran = path.join(root, "ran");
    const repo = await repository("taken", [["node", "-e", `require('fs').writeFileSync(${JSON.stringify(ran)}, 'x')`]]);
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await plugins.install(await folder("taken-local", toolSource("taken_local_hello"), { id: "taken" }));
    await expect(plugins.install("someone/taken")).rejects.toThrow(/installed already/);
    expect(existsSync(ran)).toBe(false);
  });

  it("applies only a commit that was shown, and keeps the old one when the new one does not start", async () => {
    const repo = await repository("careful");
    const first = git(repo, "rev-parse", "HEAD");
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await plugins.install("someone/careful", true);
    await writeFile(path.join(repo, "daemon.ts"), 'export default () => { throw new Error("needs a key"); };');
    git(repo, "commit", "-q", "-am", "feat: broken");
    const next = git(repo, "rev-parse", "HEAD");
    await expect(plugins.applyUpdate("careful", next)).rejects.toThrow(/Check for updates/);
    await plugins.checkUpdate("careful");
    await expect(plugins.applyUpdate("careful", next)).rejects.toThrow(/needs a key/);
    expect(plugins.get("careful")).toMatchObject({
      status: "running",
      revision: { commit: first },
      tools: ["careful_hello"],
    });
  });
});

describe("plugin manager, updating", () => {
  const SLOW = `
    import { z } from "zod";
    export default async (gomsoon) => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      gomsoon.tools.add({ name: "slow_next", description: "d", input: z.object({}), run: () => 1 });
    };
  `;

  async function updatable(id: string, source = toolSource(`${id.replace(/-/g, "_")}_hello`)) {
    const repo = await folder(id, source);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: first");
    const made = manager({ githubUrl: () => pathToFileURL(repo).href });
    await made.manager.start();
    await made.manager.install(`someone/${id}`, true);
    const first = git(repo, "rev-parse", "HEAD");
    const offer = async (text: string) => {
      await writeFile(path.join(repo, "daemon.ts"), text);
      git(repo, "commit", "-q", "-am", "feat: next");
      const next = git(repo, "rev-parse", "HEAD");
      await made.manager.checkUpdate(id);
      return next;
    };
    const installed = (commit: string) => path.join(root, "home", "plugins", "installed", id, commit);
    return { ...made, repo, first, offer, installed };
  }

  /** Resolves once the new version is loading, after the old one was stopped. */
  async function loadingAgain(plugins: PluginManager, id: string) {
    while (plugins.logs(id).filter((entry) => entry.text === "Starting").length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it.each(["the plugin", "all plugins"])("keeps the old version when %s is turned off while the new one loads", async (which) => {
    const { manager: plugins, first, offer, installed } = await updatable("paused");
    const update = plugins.applyUpdate("paused", await offer(SLOW));
    const refused = expect(update).rejects.toThrow(/was not updated/);
    await loadingAgain(plugins, "paused");
    const asked = Date.now();
    if (which === "the plugin") await plugins.setPluginEnabled("paused", false);
    else await plugins.setEnabled(false);
    expect(Date.now() - asked).toBeLessThan(2_000);
    await refused;
    expect(PluginProcess.alive).toBe(0);
    expect(plugins.get("paused").revision?.commit).toBe(first);
    expect(existsSync(installed(first))).toBe(true);
  }, 20_000);

  it("keeps the old version when Gomsoon quits while the new one loads", async () => {
    const { manager: plugins, repo, first, offer } = await updatable("quit");
    const update = plugins.applyUpdate("quit", await offer(SLOW)).catch((error: Error) => error);
    await loadingAgain(plugins, "quit");
    await plugins.close();
    await update;
    const { manager: again } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await again.start();
    await again.setPluginEnabled("quit", true);
    expect(again.get("quit")).toMatchObject({ status: "running", revision: { commit: first }, tools: ["quit_hello"] });
  }, 20_000);

  it.each(["the plugin", "all plugins"])("takes a fix for a broken plugin while %s is turned off", async (which) => {
    const broken = 'export default () => { throw new Error("broken"); };';
    const { manager: plugins, offer } = await updatable("mended", broken);
    expect(plugins.get("mended").status).toBe("failed");
    if (which === "the plugin") await plugins.setPluginEnabled("mended", false);
    else await plugins.setEnabled(false);
    const next = await offer(toolSource("mended_hello"));
    await expect(plugins.applyUpdate("mended", next)).resolves.toMatchObject({ revision: { commit: next }, error: null });
  }, 20_000);

  it("forgets what was shown when the plugin is checked again or removed", async () => {
    const { manager: plugins, offer } = await updatable("forgotten");
    const next = await offer(toolSource("forgotten_next"));
    await plugins.remove("forgotten");
    await plugins.install("someone/forgotten");
    await expect(plugins.applyUpdate("forgotten", next)).rejects.toThrow(/Check for updates/);
  });

  it("says that a plugin was stopped but that this could not be saved", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    await plugins.install(await folder("unsaved-off"), true);
    vi.spyOn(plugins.store, "put").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.setPluginEnabled("unsaved-off", false)).rejects.toThrow(/Stopped, but .*the disk is full/);
    expect(plugins.get("unsaved-off")).toMatchObject({ status: "failed", error: expect.stringContaining("the disk is full") });
  });

  it("ends on when the switch is turned off and on again at once", async () => {
    const { manager: plugins } = manager({ timing: { stopStepMs: 1_000 } });
    await plugins.start();
    await plugins.install(
      await folder("toggled", "export default () => () => new Promise((done) => setTimeout(done, 500));"),
      true,
    );
    const off = plugins.setEnabled(false);
    const on = plugins.setEnabled(true);
    await Promise.all([off, on]);
    expect(plugins.list().enabled).toBe(true);
    expect(plugins.get("toggled").status).toBe("running");
  });

  it("says whether agents get any tools", async () => {
    const { manager: plugins } = manager({ agentToolsEnabled: () => false });
    await plugins.start();
    expect(plugins.list().agentTools).toBe(false);
  });

  it("builds again after a file that crashes the compiler", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    await plugins.setEnabled(true);
    await plugins.install(await folder("fine"));
    await plugins.install(await folder("deep", `export default ${"[".repeat(3_000_000)}${"]".repeat(3_000_000)};`));
    expect(plugins.get("deep").status).toBe("failed");
    await expect(plugins.reload("fine")).resolves.toMatchObject({ status: "running" });
  }, 60_000);

  it("keeps the start of a long build failure, where the cause is", async () => {
    const script = "console.error('cause: no lock file'); console.error('x'.repeat(5000)); process.exit(1)";
    const repo = await repository("long-failure", [["node", "-e", script]]);
    const { manager: plugins } = manager({ githubUrl: () => pathToFileURL(repo).href });
    await plugins.start();
    await expect(plugins.install("someone/long-failure")).rejects.toThrow(/cause: no lock file/);
  });

  it("says that a removal could not be saved, and does not show the plugin as starting", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    await plugins.install(await folder("unsaved-removal"), true);
    vi.spyOn(plugins.store, "remove").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.remove("unsaved-removal")).rejects.toThrow(/Stopped, but .*the disk is full/);
    expect(plugins.get("unsaved-removal")).toMatchObject({ status: "failed" });
  });

  it("goes on working after turning everything off could not be saved", async () => {
    const { manager: plugins } = manager();
    await plugins.start();
    await plugins.install(await folder("off-unsaved"), true);
    vi.spyOn(plugins.store, "setEnabled").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(plugins.setEnabled(false)).rejects.toThrow(/Stopped, but/);
    await expect(plugins.reload("off-unsaved")).resolves.toMatchObject({ status: "running" });
  });

  it("starts nothing while the switch is being turned off", async () => {
    const { manager: plugins } = manager({ timing: { stopStepMs: 1_000 } });
    await plugins.start();
    const slow = "export default () => () => new Promise((done) => setTimeout(done, 500));";
    await plugins.install(await folder("slow-off", slow), true);
    await plugins.install(await folder("reloaded"));
    const off = plugins.setEnabled(false);
    await expect(plugins.reload("reloaded")).rejects.toThrow(/turned off/);
    await off;
    expect(plugins.get("reloaded").status).toBe("off");
  });
});
