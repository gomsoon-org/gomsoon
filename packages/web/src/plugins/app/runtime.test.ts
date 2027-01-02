import type { PluginList, PluginSummary } from "@gomsoon/protocol";
import { describe, expect, it } from "vitest";
import type { App } from "@gomsoon/plugin-sdk/app";
import { createPluginRegistrar } from "./registration.js";
import { choicesFrom, createAnswerGuard, createPluginRuntime, type RuntimeDeps } from "./runtime.js";
import type { ControllerHostCallbacks, ControllerInstance } from "./sandbox-host.js";

/** Test-only in-process controller harness using the shared plugin registrar for Node lifecycle tests. */
async function createTestController(callbacks: ControllerHostCallbacks): Promise<ControllerInstance> {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let live = true;
  let cleanup: (() => void) | null = null;

  const registrar = createPluginRegistrar({
    pluginId: callbacks.pluginId,
    pluginName: callbacks.pluginName,
    ui: {} as App["ui"],
    isLive: () => live,
    request: callbacks.request,
    subscribe: (name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set<(payload: unknown) => void>();
      listeners.set(name, set.add(listener));
      return () => void set.delete(listener);
    },
    useRequest: (() => ({ data: undefined, error: null, loading: false, reload: () => {} })) as App["useRequest"],
    onAction: callbacks.onAction,
  });

  try {
    const mod = { exports: {} as { default?: unknown } };
    new Function("require", "module", "exports", callbacks.code)(
      (name: string) => {
        throw new Error(`Gomsoon does not give plugins the module ${name}`);
      },
      mod,
      mod.exports,
    );
    const entry = mod.exports.default;
    if (typeof entry !== "function") throw new Error("app.tsx must export a function by default");
    const maybeCleanup: unknown = entry(registrar.app);
    cleanup = typeof maybeCleanup === "function" ? (maybeCleanup as () => void) : null;
  } finally {
    registrar.close();
  }

  return {
    manifest: registrar.manifest(),
    invokeCommand: async (commandId: string) => {
      const cmd = registrar.registry.commands.find((entry) => entry.id === commandId);
      if (!cmd) throw new Error(`Unknown command ${commandId}`);
      await cmd.run();
    },
    invokeSource: async (sourceId: string, action: "search" | "read", arg: string) => {
      const src = registrar.registry.sources.find((entry) => entry.id === sourceId);
      if (!src) throw new Error(`Unknown source ${sourceId}`);
      return action === "search" ? src.search(arg) : src.read(arg);
    },
    publish: (name: string, payload: unknown) => {
      for (const listener of listeners.get(name) ?? []) {
        try {
          listener(payload);
        } catch (error) {
          console.error(`[gomsoon] a listener of the plugin ${callbacks.pluginId} failed:`, error);
        }
      }
    },
    setEpoch: () => {},
    dispose: () => {
      live = false;
      cleanup?.();
    },
  };
}

const memory = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
};

const screen = (title: string) =>
  `module.exports.default = (app) => app.screens.add({ id: "main", title: ${JSON.stringify(title)}, component: () => null });`;

function plugin(id: string, code: string, extra: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id,
    name: id.toUpperCase(),
    description: null,
    version: null,
    source: { kind: "folder", path: `/p/${id}` },
    revision: null,
    requirement: null,
    enabled: true,
    status: "running",
    error: null,
    tools: [],
    app: { hash: code, length: code.length, api: 1, install: "first" },
    ...extra,
  };
}

const list = (...plugins: PluginSummary[]): PluginList => ({ enabled: true, version: "0.1.0", agentTools: true, plugins });

/** The "hash" of a test plugin is its code, so that a slice can be served from it. */
function setup(extra: Partial<RuntimeDeps> = {}, storage = memory()) {
  const runtime = createPluginRuntime({
    storage,
    host: () => "local",
    readSlice: async (_id, hash, offset) => hash.slice(offset, offset + 16),
    request: async () => null,
    createController: createTestController,
    settleMs: 0,
    ...extra,
  });
  const titles = () => runtime.snapshot().loaded.flatMap((p) => p.screens.map((s) => s.title));
  return { runtime, storage, titles };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("the app parts of plugins", () => {
  it("asks before it runs a plugin's code, and remembers the answer", async () => {
    const first = setup();
    await first.runtime.sync(list(plugin("a", screen("A"))));
    expect(first.runtime.snapshot().asking).toEqual([{ id: "a", name: "A", install: "first" }]);
    expect(first.titles()).toEqual([]);
    await first.runtime.answer("a", true);
    expect(first.titles()).toEqual(["A"]);
    expect(first.runtime.snapshot().asking).toEqual([]);

    const second = setup({}, first.storage);
    await second.runtime.sync(list(plugin("a", screen("A2"))));
    expect(second.titles()).toEqual(["A2"]);
  });

  it("does not run a plugin that was refused, until it is allowed", async () => {
    const { runtime, titles } = setup();
    await runtime.sync(list(plugin("a", screen("A"))));
    await runtime.answer("a", false);
    await runtime.sync(list(plugin("a", screen("A"))));
    expect(titles()).toEqual([]);
    expect(runtime.snapshot().blocked).toEqual({ a: "refused" });
    await runtime.answer("a", true);
    expect(titles()).toEqual(["A"]);
  });

  it("asks again about a plugin installed again, also while this app was closed", async () => {
    const first = setup();
    await first.runtime.sync(list(plugin("a", screen("A"))));
    await first.runtime.answer("a", true);

    const code = screen("Other");
    const later = setup({}, first.storage);
    await later.runtime.sync(
      list(plugin("a", code, { app: { hash: code, length: code.length, api: 1, install: "second" } })),
    );
    expect(later.titles()).toEqual([]);
    expect(later.runtime.snapshot().asking).toEqual([{ id: "a", name: "A", install: "second" }]);
  });

  it("lets a plugin that was turned off do nothing more", async () => {
    const calls: string[] = [];
    const code = `module.exports.default = (app) => { globalThis.kept = app; };`;
    const { runtime } = setup({
      request: async () => void calls.push("request"),
      openUrl: () => void calls.push("url"),
    });
    runtime.setNavigator({ openScreen: () => void calls.push("screen"), openChat: () => void calls.push("chat") });
    await runtime.sync(list(plugin("a", code)));
    await runtime.answer("a", true);
    await runtime.sync(list(plugin("a", code, { status: "disabled", app: null })));

    const kept = (globalThis as unknown as { kept: App }).kept;
    kept.openScreen("main");
    kept.openChat("chat-1");
    kept.openUrl("https://example.com");
    kept.toast("still here");
    await expect(kept.request("items")).rejects.toThrow("turned off");
    expect(calls).toEqual([]);
    expect(runtime.snapshot().toasts).toEqual([]);
  });

  it("takes everything away when the app moves to another computer", async () => {
    const { runtime, titles } = await loaded();
    runtime.reset();
    expect(titles()).toEqual([]);
    expect(runtime.snapshot()).toMatchObject({ catalog: [], asking: [], blocked: {}, errors: {} });
  });

  it("forgets a failure when the plugin is turned off", async () => {
    const bad = `module.exports.default = () => { throw new Error("boom"); };`;
    const { runtime } = await loaded(bad);
    expect(runtime.snapshot().errors["a"]).toContain("boom");
    await runtime.sync(list(plugin("a", bad, { status: "disabled", app: null })));
    expect(runtime.snapshot().errors).toEqual({});
  });

  it("does not allow another installation than the one that was asked about", async () => {
    const { runtime, titles } = setup();
    const code = screen("A");
    const installed = (install: string) => list(plugin("a", code, { app: { hash: code, length: code.length, api: 1, install } }));
    await runtime.sync(installed("one"));
    const [question] = runtime.snapshot().asking;
    expect(question).toEqual({ id: "a", name: "A", install: "one" });
    await runtime.sync(installed("two"));
    await runtime.answer("a", true, question!.install);
    expect(titles()).toEqual([]);
    expect(runtime.snapshot().asking).toEqual([{ id: "a", name: "A", install: "two" }]);
  });

  it("is not moved by what a plugin does to what it added", async () => {
    const code = `module.exports.default = (app) => {
      const item = { id: "main", title: "A", component: () => null };
      app.screens.add(item);
      item.title = {};
    };`;
    const { titles } = await loaded(code);
    expect(titles()).toEqual(["A"]);
  });

  it("records a failure that has no text to show", async () => {
    const { runtime } = await loaded(`module.exports.default = () => { throw Object.create(null); };`);
    expect(runtime.snapshot().errors["a"]).toContain("could not start");
  });

  it("keeps the mark of a later start when an earlier one settles", async () => {
    const starting = (storage: ReturnType<typeof memory>) =>
      JSON.parse(storage.getItem("gomsoon.plugins.starting.v1") ?? "[]") as unknown[];
    const env = setup({ settleMs: 30 });
    await env.runtime.sync(list(plugin("a", screen("A"))));
    await env.runtime.answer("a", true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await env.runtime.sync(list(plugin("a", screen("B"))));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starting(env.storage)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starting(env.storage)).toEqual([]);
  });

  it("refuses a shortcut that is not written as text", async () => {
    const code = `module.exports.default = (app) => app.commands.add({ id: "x", title: "X", shortcut: ["Mod+I"], run() {} });`;
    const { runtime } = await loaded(code);
    expect(runtime.snapshot().loaded).toEqual([]);
    expect(runtime.snapshot().errors["a"]).toContain("shortcut");
  });

  async function loaded(code = screen("A")) {
    const env = setup();
    await env.runtime.sync(list(plugin("a", code)));
    await env.runtime.answer("a", true);
    return env;
  }

  it("takes everything away when the plugin stops, and runs its cleanup", async () => {
    (globalThis as { cleaned?: number }).cleaned = 0;
    const code = `module.exports.default = (app) => { app.screens.add({ id: "main", title: "A", component: () => null }); return () => { globalThis.cleaned += 1; }; };`;
    const { runtime, titles } = await loaded(code);
    await runtime.sync(list(plugin("a", code, { status: "disabled", app: null, enabled: false })));
    expect(titles()).toEqual([]);
    expect((globalThis as { cleaned?: number }).cleaned).toBe(1);
  });

  it("replaces the code when the plugin changed", async () => {
    const { runtime, titles } = await loaded();
    await runtime.sync(list(plugin("a", screen("New"))));
    expect(titles()).toEqual(["New"]);
  });

  it("does not run code that arrives after the plugin was turned off", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { runtime, titles } = setup({
      readSlice: async (_id, hash, offset) => {
        await gate;
        return hash.slice(offset);
      },
    });
    await runtime.sync(list(plugin("a", screen("A"))));
    const answering = runtime.answer("a", true);
    // Turned off, not removed: a removed one would be hidden even if its code had run.
    const stopping = runtime.sync(list(plugin("a", screen("A"), { status: "disabled", app: null })));
    release();
    await Promise.all([answering, stopping]);
    expect(titles()).toEqual([]);
  });

  it("keeps a failure to the plugin that has it", async () => {
    const { runtime, titles } = setup();
    const bad = `module.exports.default = () => { throw new Error("boom"); };`;
    await runtime.sync(list(plugin("bad", bad), plugin("junk", "}{"), plugin("good", screen("Good"))));
    for (const id of ["bad", "junk", "good"]) await runtime.answer(id, true);
    expect(titles()).toEqual(["Good"]);
    expect(runtime.snapshot().errors["bad"]).toContain("boom");
    expect(runtime.snapshot().errors["junk"]).toBeTruthy();
  });

  it("refuses code made for a newer app", async () => {
    const { runtime } = setup();
    const code = screen("A");
    await runtime.sync(list(plugin("a", code, { app: { hash: code, length: code.length, api: 99, install: "first" } })));
    expect(runtime.snapshot().asking).toEqual([]);
    expect(runtime.snapshot().errors["a"]).toContain("Update Gomsoon");
  });

  /** An app that is gone, frozen or killed, before it saw its plugins start well. */
  async function goneAfterStart(storage: ReturnType<typeof memory>, ...plugins: PluginSummary[]) {
    const app = setup({ settleMs: 60_000 }, storage);
    await app.runtime.sync(list(...plugins));
    for (const question of [...app.runtime.snapshot().asking]) await app.runtime.answer(question.id, true);
    return app;
  }

  it("does not run again a plugin after the app was gone twice in a row right after its start", async () => {
    const storage = memory();
    const code = screen("A");
    await goneAfterStart(storage, plugin("a", code));
    // Once can be anything, such as the system ending the app: it runs again.
    const second = await goneAfterStart(storage, plugin("a", code));
    expect(second.titles()).toEqual(["A"]);
    const third = setup({}, storage);
    await third.runtime.sync(list(plugin("a", code)));
    expect(third.titles()).toEqual([]);
    expect(third.runtime.snapshot().blocked).toEqual({ a: "froze" });
    await third.runtime.answer("a", true);
    await tick();
    expect(third.titles()).toEqual(["A"]);
  });

  it("forgets one early end once the plugin has started well", async () => {
    const storage = memory();
    const code = screen("A");
    await goneAfterStart(storage, plugin("a", code));
    await setup({}, storage).runtime.sync(list(plugin("a", code)));
    await goneAfterStart(storage, plugin("a", code));
    const later = setup({}, storage);
    await later.runtime.sync(list(plugin("a", code)));
    expect(later.titles()).toEqual(["A"]);
  });

  it("blames only the plugin whose entry had not returned", async () => {
    const storage = memory();
    const probe = globalThis as { capture?: () => void };
    let atFreeze = "";
    probe.capture = () => (atFreeze = storage.getItem("gomsoon.plugins.starting.v1")!);
    const plugins = [
      plugin("a", screen("A")),
      plugin("b", `module.exports.default = () => { globalThis.capture(); };`),
    ];
    for (let run = 0; run < 2; run += 1) {
      await goneAfterStart(storage, ...plugins);
      // What a freeze inside b's entry would have left behind.
      storage.setItem("gomsoon.plugins.starting.v1", atFreeze);
    }
    probe.capture = () => {};
    const after = setup({}, storage);
    await after.runtime.sync(list(...plugins));
    expect(after.runtime.snapshot().blocked).toEqual({ b: "froze" });
    expect(after.titles()).toEqual(["A"]);
  });

  it("can block a plugin whose start failed, and does not run it again at every read", async () => {
    const probe = globalThis as { runs?: number };
    probe.runs = 0;
    const bad = `module.exports.default = () => { globalThis.runs += 1; throw new Error("boom"); };`;
    const { runtime } = await loaded(bad);
    await runtime.sync(list(plugin("a", bad)));
    await runtime.sync(list(plugin("a", bad)));
    expect(probe.runs).toBe(1);
    expect(runtime.snapshot().errors["a"]).toContain("boom");
    expect(runtime.snapshot().allowed).toEqual(["a"]);
    await runtime.answer("a", false);
    expect(runtime.snapshot().blocked).toEqual({ a: "refused" });
    expect(runtime.snapshot().allowed).toEqual([]);
  });

  it("tries again what threw once the plugin's daemon part has started anew", async () => {
    const probe = globalThis as { runs?: number };
    probe.runs = 0;
    const bad = `module.exports.default = () => { globalThis.runs += 1; throw new Error("boom"); };`;
    const { runtime } = await loaded(bad);
    await runtime.sync(list(plugin("a", bad, { status: "starting", app: null })));
    await runtime.sync(list(plugin("a", bad)));
    expect(probe.runs).toBe(2);
    expect(runtime.snapshot().errors["a"]).toContain("boom");
  });

  it("still lists as allowed a plugin whose daemon part is not running", async () => {
    const { runtime } = await loaded();
    await runtime.sync(list(plugin("a", screen("A"), { status: "failed", app: null })));
    expect(runtime.snapshot().allowed).toEqual(["a"]);
  });

  it("finds nothing to say about a plugin named like a part of every object", async () => {
    const { runtime } = setup();
    await runtime.sync(list(plugin("constructor", screen("C"))));
    await runtime.answer("constructor", true);
    expect(runtime.snapshot().blocked["constructor"]).toBeUndefined();
    expect(runtime.snapshot().errors["constructor"]).toBeUndefined();
  });

  it("keeps the mark of each start apart when one starts again before the first has settled", async () => {
    const storage = memory();
    const app = await goneAfterStart(storage, plugin("a", screen("A")));
    await app.runtime.sync(list(plugin("a", screen("A2"))));
    const marks = JSON.parse(storage.getItem("gomsoon.plugins.starting.v1")!) as unknown[][];
    expect(marks.map((mark) => mark[3])).toEqual([false, false]);
  });

  it("downloads again at the next read what did not arrive", async () => {
    let fail = true;
    const { runtime, titles } = setup({
      readSlice: async (_id, hash, offset) => {
        if (fail) throw new Error("out of touch");
        return hash.slice(offset);
      },
    });
    await runtime.sync(list(plugin("a", screen("A"))));
    await runtime.answer("a", true);
    expect(titles()).toEqual([]);
    fail = false;
    await runtime.sync(list(plugin("a", screen("A"))));
    expect(titles()).toEqual(["A"]);
    expect(runtime.snapshot().errors).toEqual({});
  });

  it("takes a refusal also while the plugin's daemon part is not running", async () => {
    const { runtime } = await loaded();
    await runtime.sync(list(plugin("a", screen("A"), { status: "failed", app: null })));
    await runtime.answer("a", false);
    // Said at once, so that it can be taken back.
    expect(runtime.snapshot().blocked).toEqual({ a: "refused" });
    await runtime.sync(list(plugin("a", screen("A"))));
    expect(runtime.snapshot().blocked).toEqual({ a: "refused" });
  });

  it("says which blocked plugins had already run, as their code may still be at work", async () => {
    const { runtime } = await loaded();
    await runtime.answer("a", false);
    expect(runtime.snapshot().ran).toEqual(["a"]);
    // Switching to another Mac does not take back what already ran.
    runtime.reset();
    expect(runtime.snapshot().ran).toEqual(["a"]);
  });

  it("applies an answer given in another window of the app", async () => {
    const { runtime, titles, storage } = await loaded();
    const other = setup({}, storage);
    await other.runtime.sync(list(plugin("a", screen("A"))));
    await other.runtime.answer("a", false);
    await runtime.refresh();
    expect(titles()).toEqual([]);
  });

  it("forgets the freeze mark when the app is closed in the ordinary way", async () => {
    const first = setup({ settleMs: 60_000 });
    await first.runtime.sync(list(plugin("a", screen("A"))));
    await first.runtime.answer("a", true);
    first.runtime.closing();
    const next = setup({}, first.storage);
    await next.runtime.sync(list(plugin("a", screen("A"))));
    expect(next.titles()).toEqual(["A"]);
  });

  it("passes what a plugin publishes to its own listeners, and asks again after a change", async () => {
    const heard: unknown[] = [];
    (globalThis as { heard?: unknown[] }).heard = heard;
    const code = `module.exports.default = (app) => { app.subscribe("changed", (p) => globalThis.heard.push(p)); app.subscribe("changed", () => { throw new Error("listener"); }); };`;
    const { runtime } = await loaded(code);
    runtime.publish("a", "changed", 1);
    runtime.publish("other", "changed", 2);
    expect(heard).toEqual([1]);
    const epoch = runtime.snapshot().epoch;
    await runtime.sync(list(plugin("a", code)));
    expect(runtime.snapshot().epoch).toBeGreaterThan(epoch);
  });
});

describe("what a plugin hands the attach list", () => {
  it("takes choices with a text id and title", () => {
    expect(choicesFrom([{ id: "1", title: "One", detail: "first", extra: 1 }, { id: "2", title: "Two" }])).toEqual([
      { id: "1", title: "One", detail: "first" },
      { id: "2", title: "Two" },
    ]);
    expect(choicesFrom([{ id: "3", title: "Three", detail: null }])).toEqual([{ id: "3", title: "Three" }]);
  });

  it("refuses anything the list cannot draw", () => {
    for (const bad of [null, {}, [null], [{ id: "1" }], [{ id: "1", title: {} }], [{ id: 1, title: "x" }], [{ id: "1", title: "x", detail: 2 }]]) {
      expect(() => choicesFrom(bad)).toThrow("cannot show");
    }
  });
});

describe("answering one consent question after another", () => {
  it("counts no tap of a quick series after the first, however long the series", () => {
    let now = 1000;
    const guard = createAnswerGuard(() => now);
    expect(guard.tap()).toBe(true);
    for (const later of [250, 260, 300]) {
      now += later;
      expect(guard.tap()).toBe(false);
    }
    now += 600;
    expect(guard.tap()).toBe(true);
  });

  it("does not count a tap that was on its way when the question appeared", () => {
    let now = 1000;
    const guard = createAnswerGuard(() => now);
    guard.shown();
    now += 100;
    expect(guard.tap()).toBe(false);
    now += 600;
    expect(guard.tap()).toBe(true);
  });
});

describe("a device whose storage refuses writes", () => {
  it("still stops a plugin the user blocks, and drops a question they refuse", async () => {
    const storage = memory();
    const first = setup({}, storage);
    await first.runtime.sync(list(plugin("a", screen("A"))));
    await first.runtime.answer("a", true);
    storage.setItem = () => {
      throw new Error("The quota has been exceeded.");
    };
    await first.runtime.answer("a", false);
    expect(first.titles()).toEqual([]);
    await first.runtime.sync(list(plugin("a", screen("A")), plugin("b", screen("B"))));
    await first.runtime.answer("b", false);
    expect(first.runtime.snapshot().asking).toEqual([]);
  });
});

describe("an answer kept only in memory", () => {
  it("gives way to one saved later, such as from another window", async () => {
    const storage = memory();
    const save = storage.setItem;
    const first = setup({}, storage);
    await first.runtime.sync(list(plugin("a", screen("A"))));
    storage.setItem = () => {
      throw new Error("The quota has been exceeded.");
    };
    await first.runtime.answer("a", true);
    expect(first.titles()).toEqual(["A"]);
    storage.setItem = save;
    const other = setup({}, storage);
    await other.runtime.sync(list(plugin("a", screen("A"))));
    await other.runtime.answer("a", false);
    await first.runtime.refresh();
    expect(first.titles()).toEqual([]);
  });
});
