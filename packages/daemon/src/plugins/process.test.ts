import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compilePlugin } from "./compile.js";
import { PluginLog } from "./logs.js";
import { PluginProcess, parseHostMessage, type PluginProcessOptions } from "./process.js";

/** Counts from the launch, so it must outlast a slow start of the process. */
const SILENCE_MS = 5_000;
const AGENT = { id: "a1", workspaceId: "w1", directory: "/tmp", provider: "claude", title: "T" };
let root: string;
const live: PluginProcess[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gomsoon-plugin-process-"));
});

afterEach(async () => {
  await Promise.all(live.splice(0).map((plugin) => plugin.stop()));
  await rm(root, { recursive: true, force: true });
});

async function launch(source: string, extra: Partial<PluginProcessOptions> = {}) {
  const directory = path.join(root, "plugin");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "daemon.ts"), source);
  const bundle = path.join(root, "run", "plugin.mjs");
  await compilePlugin(path.join(directory, "daemon.ts"), directory, bundle);
  const log = new PluginLog();
  const crashes: string[] = [];
  const started = await PluginProcess.start({
    id: "demo",
    directory,
    bundle,
    log,
    env: process.env,
    onSdk: async (method, args) => ({ method, args }),
    onPublish: () => {},
    onCrash: (reason) => crashes.push(reason),
    ...extra,
  });
  live.push(started.process);
  return { ...started, log, crashes };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a plugin's process", () => {
  it("keeps a timed-out tool tracked through its late reply", async () => {
    const { process: plugin } = await launch(`
      import { z } from "zod";
      import { existsSync } from "node:fs";
      export default (gomsoon) => {
        gomsoon.tools.add({
          name: "slow", description: "Wait for a file", access: "read",
          input: z.object({ file: z.string() }),
          run: async ({ file }) => {
            while (!existsSync(file)) await new Promise(resolve => setTimeout(resolve, 10));
            return "done";
          },
        });
      };
    `, { timing: { callMs: 100 } });
    const release = vi.fn();
    const file = path.join(root, "finish");
    await expect(plugin.call("slow", { file }, AGENT, release)).rejects.toThrow(/took longer/);
    expect(release).not.toHaveBeenCalled();
    await writeFile(file, "");
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });

  it("loads tools declared with zod, checks input with them, and runs them", async () => {
    const { process: plugin, tools } = await launch(`
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({
          name: "count_words",
          description: "Counts words",
          access: "read",
          input: z.object({ text: z.string().min(1) }),
          run: ({ text }, { agent }) => ({ words: text.split(/\\s+/).length, agent: agent.id }),
        });
      };
    `);
    expect(tools).toEqual([
      expect.objectContaining({ name: "count_words", access: "read", inputSchema: expect.objectContaining({ type: "object" }) }),
    ]);
    await expect(plugin.call("count_words", { text: "a b c" }, AGENT)).resolves.toEqual({ words: 3, agent: "a1" });
    await expect(plugin.call("count_words", { text: "" }, AGENT)).rejects.toThrow(/'text'/);
  });

  it("relays SDK calls to the daemon and prints to the plugin log", async () => {
    const { process: plugin, log } = await launch(`
      import { z } from "zod";
      export default (gomsoon) => {
        console.log("hello from", gomsoon.plugin.id);
        gomsoon.tools.add({
          name: "ask", description: "d", input: z.object({}),
          run: () => gomsoon.agents.list(),
        });
      };
    `);
    await expect(plugin.call("ask", {}, AGENT)).resolves.toEqual({ method: "agents.list", args: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(log.entries().map((entry) => entry.text)).toContain("hello from demo");
  });

  it("fails to load when the entry throws, with the process gone", async () => {
    await expect(launch(`export default () => { throw new Error("no config"); };`)).rejects.toThrow(
      "no config",
    );
  });

  it("refuses an entry that takes too long", async () => {
    await expect(
      launch(`export default () => new Promise(() => {});`, { timing: { loadMs: 300 } }),
    ).rejects.toThrow(/did not finish loading/);
  });

  it("reports a crash after it loaded", async () => {
    const { process: plugin, crashes } = await launch(`
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "die", description: "d", input: z.object({}), run: () => process.exit(3) });
      };
    `);
    await expect(plugin.call("die", {}, AGENT)).rejects.toThrow(/code 3/);
    expect(crashes).toEqual(["The plugin exited with code 3"]);
    expect(plugin.running).toBe(false);
  });

  it("stops a plugin that ignores stop, with what it started", async () => {
    const { process: plugin } = await launch(`
      import { spawn } from "node:child_process";
      import { z } from "zod";
      export default (gomsoon) => {
        process.on("SIGTERM", () => {});
        const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
        gomsoon.tools.add({ name: "pid", description: "d", input: z.object({}), run: () => child.pid });
        return () => new Promise(() => {});
      };
    `, { timing: { stopStepMs: 300 } });
    const grandchild = (await plugin.call("pid", {}, AGENT)) as number;
    expect(alive(grandchild)).toBe(true);
    await plugin.stop();
    expect(alive(grandchild)).toBe(false);
  });

  it("stops a plugin that stops answering", async () => {
    const { process: plugin, crashes } = await launch(`
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "hang", description: "d", input: z.object({}), run: () => { for (;;) {} } });
      };
    `, { timing: { pingMs: 50, silenceMs: SILENCE_MS, stopStepMs: 200 } });
    await expect(plugin.call("hang", {}, AGENT)).rejects.toThrow(/stopped answering/);
    expect(crashes).toEqual(["The plugin stopped answering"]);
  });

  it("does not take a pause of the daemon's own, such as sleep, for a hung plugin", async () => {
    const { process: plugin, crashes } = await launch(`export default () => {};`, {
      timing: { pingMs: 100, silenceMs: SILENCE_MS },
    });
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 3_600_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    clock.mockRestore();
    expect(crashes).toEqual([]);
    expect(plugin.running).toBe(true);
  });

  it("ignores junk a plugin writes into its channel to the daemon", async () => {
    const { process: plugin, log } = await launch(`
      import { writeSync } from "node:fs";
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "junk", description: "d", input: z.object({}),
          run: () => { writeSync(3, "garbage\\n"); return "sent"; } });
      };
    `);
    await expect(plugin.call("junk", {}, AGENT)).resolves.toBe("sent");
    expect(plugin.running).toBe(true);
    expect(log.entries().map((entry) => entry.text).join()).toMatch(/was ignored/);
  });

  it("refuses what is too large where the plugin can see why", async () => {
    const { process: plugin } = await launch(`
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "big", description: "d", input: z.object({}),
          run: () => "x".repeat(5_000_000) });
        gomsoon.tools.add({ name: "shout", description: "d", input: z.object({}),
          run: () => gomsoon.publish("big", "x".repeat(9_000_000)) });
        gomsoon.tools.add({ name: "keep", description: "d", input: z.object({}),
          run: () => gomsoon.storage.set("big", "x".repeat(9_000_000)) });
      };
    `);
    await expect(plugin.call("big", {}, AGENT)).rejects.toThrow(/larger than 4 MB/);
    await expect(plugin.call("shout", {}, AGENT)).rejects.toThrow(/larger than 4 MB/);
    await expect(plugin.call("keep", {}, AGENT)).rejects.toThrow(/larger than 4 MB/);
    expect(plugin.running).toBe(true);
  });

  it("stops a plugin that writes an endless message itself", async () => {
    const { process: plugin, crashes } = await launch(`
      import { writeSync } from "node:fs";
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "flood", description: "d", input: z.object({}), run: () => {
          const text = "x".repeat(65_536);
          for (let written = 0; written < 9_000_000; ) {
            try { written += writeSync(3, text); }
            catch (error) { if (error.code !== "EAGAIN") break; }
          }
          return new Promise(() => {});
        } });
      };
    `);
    await expect(plugin.call("flood", {}, AGENT)).rejects.toThrow(/larger than 8 MB/);
    expect(crashes).toHaveLength(1);
  });

  it("ends the plugin, not the daemon, when a message cannot be handled", async () => {
    const { process: plugin, crashes } = await launch(
      `
      import { writeSync } from "node:fs";
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "deep", description: "d", input: z.object({}), run: () => {
          writeSync(3, '{"type":"publish","name":"a","payload":' + "[".repeat(4000) + "]".repeat(4000) + "}\\n");
          return new Promise(() => {});
        } });
      };
    `,
      {
        onPublish: () => {
          throw new RangeError("Maximum call stack size exceeded");
        },
      },
    );
    await expect(plugin.call("deep", {}, AGENT)).rejects.toThrow(/could not handle/);
    expect(crashes).toHaveLength(1);
  });

  it("stops a plugin that keeps sending junk", async () => {
    const { process: plugin, crashes } = await launch(`
      import { writeSync } from "node:fs";
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "junk", description: "d", input: z.object({}), run: () => {
          writeSync(3, "junk\\n".repeat(500));
          return new Promise(() => {});
        } });
      };
    `);
    await expect(plugin.call("junk", {}, AGENT)).rejects.toThrow(/does not know/);
    expect(crashes).toHaveLength(1);
  });

  it("says at once why tools it cannot accept were refused", async () => {
    const started = Date.now();
    await expect(
      launch(
        `
        import { z } from "zod";
        export default (gomsoon) => {
          gomsoon.tools.add({ name: "wordy", description: "d".repeat(4001), input: z.object({}), run: () => 1 });
        };
      `,
        { timing: { loadMs: 10_000 } },
      ),
    ).rejects.toThrow(/description of the tool wordy/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("takes what it started with it when Gomsoon is gone", async () => {
    const { process: plugin } = await launch(
      `
      import { spawn } from "node:child_process";
      import { z } from "zod";
      export default (gomsoon) => {
        const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
        gomsoon.tools.add({ name: "pid", description: "d", input: z.object({}), run: () => child.pid });
      };
    `,
      { timing: { stopStepMs: 20_000 } },
    );
    const child = (await plugin.call("pid", {}, AGENT)) as number;
    // Long enough for the child to have started ignoring SIGTERM.
    await new Promise((resolve) => setTimeout(resolve, 500));
    // As the host sees a daemon that was killed: the pipe to it closes.
    (plugin as unknown as { channel: { destroy(): void } }).channel.destroy();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const left = alive(child);
    if (left) process.kill(child, "SIGKILL");
    expect(left).toBe(false);
  }, 60_000);

  it("stops what a plugin started in a group of its own", async () => {
    const { process: plugin } = await launch(`
      import { spawn } from "node:child_process";
      import { z } from "zod";
      export default (gomsoon) => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
        child.unref();
        gomsoon.tools.add({ name: "pid", description: "d", input: z.object({}), run: () => child.pid });
      };
    `, { timing: { stopStepMs: 300 } });
    const child = (await plugin.call("pid", {}, AGENT)) as number;
    await plugin.stop();
    expect(alive(child)).toBe(false);
  });

  it("lets a plugin save its data while it cleans up", async () => {
    const saved: unknown[] = [];
    const { process: plugin } = await launch(
      `export default (gomsoon) => async () => {
        await gomsoon.storage.set("first", 1);
        await gomsoon.storage.set("second", 2);
      };`,
      { onSdk: async (_method, args) => void saved.push(args) },
    );
    await plugin.stop();
    expect(saved).toEqual([
      { name: "first", value: 1 },
      { name: "second", value: 2 },
    ]);
  });

  it("answers undefined for data that was never saved, and takes a tool with extra keys", async () => {
    const { process: plugin, tools } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "missing", description: "d", input: z.looseObject({}),
          run: async () => (await gomsoon.storage.get("never")) === undefined });
      };
    `,
      { onSdk: async () => undefined },
    );
    expect(tools[0]!.inputSchema["additionalProperties"]).toBe(true);
    await expect(plugin.call("missing", {}, AGENT)).resolves.toBe(true);
  });

  it("loads a package from the plugin's own folder the way the guide says", async () => {
    const pkg = path.join(root, "plugin", "node_modules", "located");
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "located", main: "index.js" }));
    await writeFile(path.join(pkg, "index.js"), "module.exports = () => __dirname;");
    const { process: plugin } = await launch(`
      import { createRequire } from "node:module";
      import path from "node:path";
      import { z } from "zod";
      export default (gomsoon) => {
        const own = createRequire(path.join(gomsoon.plugin.directory, "package.json"));
        const located = own("located");
        gomsoon.tools.add({ name: "where", description: "d", input: z.object({}), run: () => located() });
      };
    `);
    await expect(plugin.call("where", {}, AGENT)).resolves.toBe(await realpath(pkg));
  });

  it("serves a flood of calls a few at a time, refusing none", async () => {
    let active = 0;
    let most = 0;
    const { process: plugin } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "flood", description: "d", input: z.object({}), run: async () => {
          const all = await Promise.allSettled(Array.from({ length: 2000 }, () => gomsoon.agents.list()));
          return all.filter((call) => call.status === "rejected").length;
        } });
      };
    `,
      {
        onSdk: async () => {
          most = Math.max(most, ++active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active -= 1;
          return null;
        },
      },
    );
    await expect(plugin.call("flood", {}, AGENT)).resolves.toBe(0);
    expect(most).toBeLessThanOrEqual(8);
  }, 30_000);

  it("holds only so much for a plugin that asks faster than it reads", async () => {
    const big = "x".repeat(1_000_000);
    const { process: plugin } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "greedy", description: "d", input: z.object({}), run: async () => {
          for (const until = Date.now() + 1500; Date.now() < until; ) {
            void gomsoon.storage.get("a");
            await new Promise((done) => setImmediate(done));
          }
          return "done";
        } });
      };
    `,
      { onSdk: async () => big },
    );
    const channel = (plugin as unknown as { channel: { writableLength: number } }).channel;
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, channel.writableLength)), 5);
    // Not awaited: its answer comes after thousands of large replies, far longer than the test needs.
    void plugin.call("greedy", {}, AGENT).catch(() => {});
    await new Promise((done) => setTimeout(done, 2_500));
    clearInterval(watch);
    expect(most).toBeLessThan(20_000_000);
    expect(plugin.running).toBe(true);
  }, 30_000);

  it("still stops a plugin that loops after asking for much", async () => {
    const big = "x".repeat(1_000_000);
    const { process: plugin, crashes } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "wedge", description: "d", input: z.object({}), run: () => {
          for (let i = 0; i < 200; i++) void gomsoon.storage.get("a");
          setTimeout(() => { for (;;) {} }, 50);
          return new Promise(() => {});
        } });
      };
    `,
      { onSdk: async () => big, timing: { pingMs: 100, silenceMs: SILENCE_MS, stopStepMs: 200 } },
    );
    await expect(plugin.call("wedge", {}, AGENT)).rejects.toThrow(/stopped answering/);
    expect(crashes).toHaveLength(1);
  }, 30_000);

  it("saves in the order the plugin asked", async () => {
    const done: number[] = [];
    const { process: plugin } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "save", description: "d", input: z.object({}), run: async () => {
          await Promise.all(Array.from({ length: 20 }, (_, i) => gomsoon.storage.set("list", i)));
        } });
      };
    `,
      {
        onSdk: async (_method, args) => {
          const { value } = args as { value: number };
          // Later saves would overtake earlier ones if they ran side by side.
          await new Promise((resolve) => setTimeout(resolve, 20 - value));
          done.push(value);
          return null;
        },
      },
    );
    await plugin.call("save", {}, AGENT);
    expect(done).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("keeps every save it was asked for before the plugin exited", async () => {
    const saved: string[] = [];
    const { process: plugin } = await launch(
      `
      export default (gomsoon) => () => {
        const big = "x".repeat(1_000_000);
        void gomsoon.storage.set("first", big);
        void gomsoon.storage.set("second", big);
        for (let i = 0; i < 2000; i++) void gomsoon.storage.set("n" + i, i);
      };
    `,
      {
        onSdk: async (_method, args) => {
          await new Promise((done) => setTimeout(done, 1));
          saved.push((args as { name: string }).name);
          return null;
        },
      },
    );
    await plugin.stop();
    expect(saved).toHaveLength(2002);
    expect(saved.slice(0, 2)).toEqual(["first", "second"]);
    expect(saved.at(-1)).toBe("n1999");
  }, 30_000);

  it("still reads a plugin's answers while many of its calls wait", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { process: plugin } = await launch(
      `
      import { z } from "zod";
      export default (gomsoon) => {
        gomsoon.tools.add({ name: "many", description: "d", input: z.object({}), run: () => {
          for (let i = 0; i < 2000; i++) void gomsoon.storage.get("a");
          return "done";
        } });
      };
    `,
      { onSdk: async () => held },
    );
    // Its answer is behind the calls in the pipe: a plugin that is not read is taken for hung.
    await expect(plugin.call("many", {}, AGENT)).resolves.toBe("done");
    release();
  }, 10_000);

  it("saves while cleaning up although other calls are still under way", async () => {
    const saved: unknown[] = [];
    const { process: plugin } = await launch(
      `export default (gomsoon) => {
        // Enough that the daemon stops reading, asked for once it has loaded.
        setTimeout(() => {
          for (let i = 0; i < 10_000; i++) gomsoon.agents.start({}).catch(() => {});
        }, 50);
        return () => gomsoon.storage.set("state", 1);
      };`,
      {
        onSdk: (method, args) =>
          method === "storage.set" ? Promise.resolve(void saved.push(args)) : new Promise(() => {}),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    await plugin.stop();
    expect(saved).toEqual([{ name: "state", value: 1 }]);
  }, 20_000);
});

describe("messages from a plugin", () => {
  it("are refused unless they have a known shape", () => {
    expect(parseHostMessage(null)).toBeNull();
    expect(parseHostMessage({ type: "result", id: -1, ok: true })).toBeNull();
    expect(parseHostMessage({ type: "sdk", id: 1, method: "x".repeat(65) })).toBeNull();
    expect(
      parseHostMessage({
        type: "ready",
        requests: [],
        tools: [{ name: "Bad", description: "d", inputSchema: { type: "object" }, access: "read" }],
      }),
    ).toBeNull();
    expect(parseHostMessage({ type: "listen", events: Array(21).fill("e") })).toBeNull();
    expect(parseHostMessage({ type: "publish", name: "a/b" })).toBeNull();
    expect(parseHostMessage({ type: "pong" })).toEqual({ type: "pong" });
  });
});
