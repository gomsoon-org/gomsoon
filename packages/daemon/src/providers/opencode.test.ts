import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigSchema, type PermissionMode } from "@gomsoon/protocol";
import { opencodeFixture } from "../chat/opencode-fixture.js";
import { CustomAgents } from "./custom.js";
import { openCodeAgentFor, withOpenCode } from "./opencode.js";
import { ProviderRegistry } from "./registry.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-opencode-test-"));
  tempDirs.push(dir);
  const script = join(dir, "opencode.mjs");
  const log = join(dir, "wire.ndjson");
  await writeFile(script, opencodeFixture);
  await writeFile(log, "");
  const identity = join(dir, "identity");
  return {
    dir,
    script,
    identity,
    adapter: withOpenCode([], identity)[0]!.adapter,
    config: DaemonConfigSchema.parse({ providers: { opencode: { command: [process.execPath, script] } } }),
    env: (extra: Record<string, string> = {}) => ({ PATH: process.env["PATH"], HOME: dir, OPENCODE_LOG: log, ...extra }),
    wire: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

type Effect = "allow" | "ask" | "deny";

/** Loads the plugin exactly as the launch configuration names it. */
async function policy(mode: PermissionMode, env: Record<string, string> = {}) {
  const { adapter } = await setup();
  const spec = adapter.buildLaunchSpec({
    config: DaemonConfigSchema.parse({}),
    modeId: mode,
    baseEnv: { PATH: "/usr/bin", HOME: "/Users/dev", ...env },
  });
  const content = JSON.parse(spec.env["OPENCODE_CONFIG_CONTENT"]!);
  const [url, options] = content.plugins
    ? [content.plugins.at(-1).package, content.plugins.at(-1).options]
    : content.plugin.at(-1);
  const directory = fileURLToPath(url);
  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const { default: plugin } = await import(pathToFileURL(join(directory, manifest.exports["./server"])).href);
  return { plugin, options, content, spec };
}

describe("OpenCode 2 permission policy", () => {
  // OpenCode's own decision for an action → what the chat's permission makes of it.
  const table: [PermissionMode, string, Effect, Effect][] = [
    ["ask", "shell", "allow", "ask"],
    ["ask", "edit", "allow", "ask"],
    ["ask", "webfetch", "allow", "ask"],
    ["ask", "execute", "allow", "ask"],
    ["ask", "some_mcp_tool", "allow", "ask"],
    ["ask", "read", "allow", "allow"],
    ["ask", "grep", "allow", "allow"],
    ["ask", "read", "ask", "ask"],
    ["ask", "external_directory", "ask", "ask"],
    ["plan", "shell", "allow", "ask"],
    ["plan", "edit", "allow", "deny"],
    ["plan", "edit", "ask", "deny"],
    ["plan", "read", "allow", "allow"],
    ["auto", "shell", "ask", "allow"],
    ["auto", "edit", "ask", "allow"],
    ["auto", "external_directory", "ask", "allow"],
  ];
  const run = async (mode: PermissionMode) => {
    const { plugin, options } = await policy(mode);
    const hooks: ((event: { action: string; effect: Effect }) => void)[] = [];
    const agents = new Map<string, { mode?: string; permissions: unknown[] }>([["build", { permissions: [] }]]);
    const before: ((event: { info?: unknown }) => void)[] = [];
    await plugin.setup({
      options,
      tool: { hook: async (_: string, callback: (typeof before)[number]) => void before.push(callback) },
      permission: { hook: async (_: string, callback: (typeof hooks)[number]) => void hooks.push(callback) },
      agent: {
        transform: async (callback: (editor: unknown) => void) =>
          callback({
            list: () => [...agents.values()],
            update: (id: string, change: (agent: unknown) => void) => {
              const agent = agents.get(id) ?? { permissions: [] };
              change(agent);
              agents.set(id, agent);
            },
          }),
      },
    });
    const decide = (action: string, effect: Effect) => {
      const event = { action, effect };
      for (const hook of hooks) hook(event);
      return event.effect;
    };
    /** Whether OpenCode may run this tool, by its namespace and name. */
    const runs = (namespace: string | undefined, name: string) => {
      try {
        for (const hook of before) hook({ info: { name, options: { namespace } } });
        return true;
      } catch {
        return false;
      }
    };
    return { decide, agents, options, runs };
  };

  it.each(table)("in %s, %s that OpenCode would %s becomes %s", async (mode, action, native, want) => {
    expect((await run(mode)).decide(action, native)).toBe(want);
  });

  it("never lifts a denial and never starts a subagent, whose result a finished turn would lose", async () => {
    for (const mode of ["plan", "ask", "auto"] as const) {
      const { decide, agents, options } = await run(mode);
      for (const action of ["shell", "edit", "read", "external_directory", "other"]) expect(decide(action, "deny")).toBe("deny");
      for (const effect of ["allow", "ask", "deny"] as const) expect(decide("subagent", effect)).toBe("deny");
      expect(agents.get("build")!.permissions).toEqual([{ action: "subagent", resource: "*", effect: "deny" }]);
      expect(agents.get(options.marker)?.mode).toBe("primary");
    }
  });

  it("stops OpenCode 2's own tools that change things without a permission check, except in Allow all", async () => {
    const unchecked = [
      ["automation", "create"], ["automation", "update"], ["automation", "resume"], ["automation", "delete"],
      ["opencode", "worktree_create"], ["opencode", "move"], ["opencode.session", "create"],
      ["opencode.session", "prompt"], ["opencode.session", "interrupt"], ["opencode", "added_later"],
    ] as const;
    const harmless = [
      ["automation", "list"], ["opencode", "worktree_list"], ["opencode", "models"], ["opencode.session", "search"],
      ["opencode.session", "read"], ["opencode", "worktree_remove"], [undefined, "shell"], ["my_mcp", "create"],
    ] as const;
    for (const mode of ["ask", "plan", "auto"] as const) {
      const { runs } = await run(mode);
      for (const [namespace, name] of unchecked) expect([mode, name, runs(namespace, name)]).toEqual([mode, name, mode === "auto"]);
      for (const [namespace, name] of harmless) expect([mode, name, runs(namespace, name)]).toEqual([mode, name, true]);
    }
  });
});

describe("OpenCode 1 permission policy", () => {
  type Rules = Record<string, Effect | Record<string, Effect>>;
  const match = (text: string, pattern: string) =>
    new RegExp("^" + [...pattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[^\w]/g, "\\$&"))).join("") + "$", "s").test(text);
  /** OpenCode 1: defaults, the built-in agent, the global rules, then the agent's own rules; the last match wins. */
  const evaluate = (agent: string, config: { permission?: Rules | Effect; agent?: Record<string, { permission?: Rules }> }, action: string, target: string): Effect => {
    let effect: Effect = "ask";
    const builtin: Rules = agent === "plan" ? { edit: "deny" } : {};
    const own = typeof config.permission === "string" ? { "*": config.permission } : config.permission;
    for (const rules of [{ "*": "allow" } as Rules, builtin, own ?? {}, config.agent?.[agent]?.permission ?? {}])
      for (const [key, value] of Object.entries(rules))
        for (const [pattern, result] of typeof value === "string" ? [["*", value] as const] : Object.entries(value))
          if (match(action, key) && match(target, pattern)) effect = result;
    return effect;
  };
  const loaded = new Map<PermissionMode, Awaited<ReturnType<typeof policy>>>();
  const apply = async (mode: PermissionMode, config: Record<string, unknown>) => {
    if (!loaded.has(mode)) loaded.set(mode, await policy(mode));
    const { plugin, options } = loaded.get(mode)!;
    const hooks = await plugin.server({}, options);
    await hooks.config(config);
    return config as Parameters<typeof evaluate>[1];
  };

  it("holds for every mix of the user's rules", async () => {
    const effects = [undefined, "allow", "ask", "deny"] as const;
    const wrong: unknown[] = [];
    let checked = 0;
    for (const mode of ["plan", "ask", "auto"] as const) {
      const agent = mode === "plan" ? "plan" : "build";
      for (const all of effects) for (const bash of effects) for (const push of effects)
        for (const edit of effects) for (const agentEdit of effects) {
          const permission: Rules = {
            ...(all ? { "*": all } : {}),
            ...(bash || push ? { bash: { ...(bash ? { "*": bash } : {}), ...(push ? { "git push*": push } : {}) } } : {}),
            ...(edit ? { edit } : {}),
          };
          const native = () => ({
            permission: structuredClone(permission),
            agent: agentEdit ? { [agent]: { permission: { edit: agentEdit } } } : {},
          });
          const before = native();
          const after = await apply(mode, native());
          const where = JSON.stringify({ mode, permission, agentEdit });
          for (const [action, target] of [["bash", "ls"], ["bash", "git push x"], ["edit", "a.ts"], ["my_mcp", "*"]] as const) {
            const was = evaluate(agent, before, action, target);
            const now = evaluate(agent, after, action, target);
            const want = mode === "plan" && action === "edit" ? "deny" : was === "deny" ? "deny" : mode === "auto" ? "allow" : "ask";
            if (now !== want) wrong.push([where, action, target, now, want]);
            checked++;
          }
          if (mode !== "auto" && evaluate(agent, after, "task", "general") !== "deny") wrong.push([where, "task"]);
        }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBe(3 * 4 ** 5 * 4);
  });

  it("keeps plain reading free and secrets guarded in Ask", async () => {
    const after = await apply("ask", {});
    expect(evaluate("build", after, "read", "src/app.ts")).toBe("allow");
    expect(evaluate("build", after, "read", ".env")).toBe("ask");
    expect(evaluate("build", after, "read", ".env.example")).toBe("allow");
    expect(evaluate("build", after, "grep", "x")).toBe("allow");
    expect(evaluate("build", after, "external_directory", "/etc/*")).toBe("ask");
    const strict = await apply("ask", { permission: { read: "ask", grep: "deny" } });
    expect(evaluate("build", strict, "read", "src/app.ts")).toBe("ask");
    expect(evaluate("build", strict, "grep", "x")).toBe("deny");
  });

  it("keeps Plan read-only and subagents off whatever comes later in the user's rules", async () => {
    const after = await apply("plan", {
      permission: { task: "allow", "t*": "allow" },
      agent: { plan: { permission: { edit: "allow", task: "allow", "e*": "allow", "*": "ask" } } },
    });
    expect(evaluate("plan", after, "edit", "a.ts")).toBe("deny");
    expect(evaluate("plan", after, "task", "general")).toBe("deny");
  });

  it("keeps a denial that is spelled like one of the policy's own patterns", async () => {
    const all = await apply("ask", { permission: { bash: "allow", "**": "deny" } });
    for (const action of ["bash", "read", "edit", "my_mcp"]) expect(evaluate("build", all, action, "x")).toBe("deny");
    const some = await apply("ask", { permission: { "**": { secret: "deny" }, "rea?": "deny" } });
    expect(evaluate("build", some, "bash", "ls")).toBe("ask");
    expect(evaluate("build", some, "bash", "secret")).toBe("deny");
    expect(evaluate("build", some, "read", "a.ts")).toBe("deny");
  });

  it("refuses edits in Plan for every agent", async () => {
    const after = await apply("plan", { permission: { edit: "allow" }, agent: { build: { permission: { edit: "allow" } } } });
    expect(evaluate("build", after, "edit", "a.ts")).toBe("deny");
  });

  it("does not let a rule for a tool whose name resembles a read run by itself", async () => {
    const after = await apply("ask", { permission: { "read*": "allow", "my_*": "allow" } });
    expect(evaluate("build", after, "read_and_run", "*")).toBe("ask");
    expect(evaluate("build", after, "my_tool", "*")).toBe("ask");
  });
});

describe("OpenCode launch", () => {
  it("marks each launch differently, so that a configured agent cannot pass for the policy", async () => {
    const [first, second] = [await policy("ask"), await policy("ask")];
    expect(first.options.marker).not.toBe(second.options.marker);
    const session = (agent: string) => ({
      configOptions: [{ id: "mode", currentValue: "build", options: [{ value: "build" }, { value: agent }] }],
    });
    expect(openCodeAgentFor("ask", session(first.options.marker), first.spec.env)).toBe("build");
    expect(openCodeAgentFor("ask", session(second.options.marker), first.spec.env)).toBeUndefined();
    expect(openCodeAgentFor("ask", session("gomsoon-ask"), first.spec.env)).toBeUndefined();
  });

  it("loads after the plugins of OpenCode 2's own plugin list", async () => {
    const { content } = await policy("ask", {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: ["their-plugin"] }),
    });
    expect(content.plugin).toBeUndefined();
    expect(content.plugins).toEqual(["their-plugin", { package: expect.stringMatching(/^file:/), options: expect.anything() }]);
    await expect(policy("ask", { OPENCODE_CONFIG_CONTENT: '{"plugins":"x"}' })).rejects.toThrow(/OPENCODE_CONFIG_CONTENT/);
  });

  it("adds acp once and keeps the user's inline configuration", async () => {
    const { content, spec } = await policy("ask", {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "alpha/x", plugin: ["their-plugin"] }),
    });
    expect(spec.command).toBe("opencode");
    expect(spec.args).toEqual(["acp"]);
    expect(content.model).toBe("alpha/x");
    expect(content.plugin[0]).toBe("their-plugin");
    expect(content.plugin).toHaveLength(2);
    const { adapter } = await setup();
    expect(
      adapter.buildLaunchSpec({
        config: DaemonConfigSchema.parse({ providers: { opencode: { command: ["/opt/opencode", "acp", "--print-logs"] } } }),
      }).args,
    ).toEqual(["acp", "--print-logs"]);
  });

  it("refuses inline configuration it cannot extend instead of dropping the policy", async () => {
    await expect(policy("ask", { OPENCODE_CONFIG_CONTENT: "{ not json" })).rejects.toThrow(/OPENCODE_CONFIG_CONTENT/);
  });

  it("finds the CLI where the official installer puts it when PATH omits that folder", async () => {
    const { adapter, dir, script } = await setup();
    const bin = join(dir, ".opencode", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "opencode"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(join(bin, "opencode"), 0o755);
    const found = await adapter.discoverModels({
      config: DaemonConfigSchema.parse({}),
      baseEnv: { PATH: "/usr/bin:/bin", HOME: dir },
    });
    expect(found.binaryPath).toBe(join(bin, "opencode"));
  });
});

describe("OpenCode discovery", () => {
  it.each(["MODEL_ERROR", "MALFORMED_MODEL"])("retains the other models after %s", async (error) => {
    const { adapter, config, env } = await setup();
    const found = await adapter.discoverModels({ config, baseEnv: env({ [error]: "1" }) });
    expect(found.models.map(model => model.reasoningLevels)).toEqual([["low", "default"], []]);
    expect(found.models[1]?.effortDiscoveryFailed).toBe(true);
  });

  it("discovers variants even if the initial model has none", async () => {
    const { adapter, config, env } = await setup();
    const found = await adapter.discoverModels({ config, baseEnv: env({ NO_INITIAL_EFFORT: "1" }) });
    expect(found.models.map(model => model.reasoningLevels)).toEqual([[], ["low", "default"]]);
  });

  it("keeps the backend in the identity of models that share a name", async () => {
    const { adapter, config, env } = await setup();
    const found = await adapter.discoverModels({ config, baseEnv: env() });
    expect(found.attachmentSupport).toBe("images");
    expect(found.models.map(({ id, label, isDefault }) => ({ id, label, isDefault }))).toEqual([
      { id: "alpha/shared-model", label: "Alpha / Shared", isDefault: true },
      { id: "beta/shared-model", label: "Beta / Shared", isDefault: false },
    ]);
    expect(found.models[0]).toMatchObject({ reasoningLevels: ["low", "default"], reasoningLabels: { low: "Low", default: "Default" } });
    expect(found.models.every((m) => m.provider === "opencode" && m.supportsReasoningEffort)).toBe(true);
  });

  it.each([
    ["session/delete", {}],
    ["cli/session/delete", { OPENCODE_FIXTURE_V1: "1" }],
  ])("removes its temporary session from the user's history with %s", async (method, extra) => {
    const { adapter, config, env, wire } = await setup();
    await adapter.discoverModels({ config, baseEnv: env(extra as Record<string, string>) });
    expect((await wire()).filter((m) => m.method === method).map((m) => m.params.sessionId)).toEqual(["ses_fixture1"]);
  });

  it("tells a missing CLI, missing models and a broken CLI apart", async () => {
    const { adapter, config, env } = await setup();
    await expect(
      adapter.discoverModels({
        config: DaemonConfigSchema.parse({ providers: { opencode: { command: ["/missing/opencode"] } } }),
      }),
    ).rejects.toMatchObject({ code: "binary_not_found", message: expect.stringContaining("https://opencode.ai") });
    for (const extra of [{ OPENCODE_NO_MODELS: "1" }, { OPENCODE_CATALOG_EMPTY: "1" }] as Record<string, string>[])
      await expect(adapter.discoverModels({ config, baseEnv: env(extra) })).rejects.toMatchObject({
        code: "auth_required",
        message: expect.stringContaining("opencode auth login"),
      });
    await expect(adapter.discoverModels({ config, baseEnv: env({ OPENCODE_EXIT_CRASH: "1" }) })).rejects.toMatchObject({
      code: "protocol_error",
      message: expect.stringContaining("opencode acp"),
    });
    await expect(adapter.discoverModels({ config, baseEnv: env({ OPENCODE_PROTOCOL: "9" }) })).rejects.toMatchObject({
      message: expect.stringContaining("version 9"),
    });
  });
});

describe("OpenCode duplicates", () => {
  const agent = { name: "Mine", executable: "opencode", args: ["acp"], env: {}, enabled: true };
  const registry = (identity: string, custom: CustomAgents, builtin = true) =>
    new ProviderRegistry(() => DaemonConfigSchema.parse({}), {
      identityDirectory: identity,
      registrations: [
        ...(builtin ? withOpenCode([], identity, custom) : []),
        ...custom.registrations(),
      ],
    });

  it("is registered once and never replaces a plugin of the same name", async () => {
    const { identity, adapter } = await setup();
    expect(withOpenCode(withOpenCode([], identity), identity)).toHaveLength(1);
    const plugin = { source: "plugin:opencode", adapter: { ...adapter } };
    expect(withOpenCode([plugin], identity)).toEqual([plugin]);
    await mkdir(identity, { recursive: true });
    await writeFile(join(identity, "owners.json"), JSON.stringify({ opencode: "someone-else" }));
    expect(withOpenCode([], identity)).toEqual([]);
  });

  it("refuses to add, enable or edit a custom agent into a second OpenCode", async () => {
    const { dir, identity } = await setup();
    const custom = new CustomAgents(dir);
    const host = registry(identity, custom);
    const conflict = { status: 409, message: expect.stringContaining("OpenCode is already integrated") };
    expect(custom.save(agent, host)).toMatchObject(conflict);
    expect(custom.save({ ...agent, executable: "/opt/homebrew/bin/opencode" }, host)).toMatchObject(conflict);
    expect(custom.save({ ...agent, args: ["--print-logs", "acp"] }, host)).toMatchObject(conflict);

    const off = custom.save({ ...agent, enabled: false }, host) as { agent: { id: string; revision: number } };
    expect(off).toMatchObject({ status: 200 });
    expect(custom.save({ ...agent, id: off.agent.id, revision: off.agent.revision }, host)).toMatchObject(conflict);
    // Another account or configuration is not a duplicate.
    expect(custom.save({ ...agent, env: { XDG_DATA_HOME: "/Users/dev/other" } }, host)).toMatchObject({ status: 200 });
    await host.dispose();
  });

  it("gives way to an enabled custom OpenCode agent from an earlier version", async () => {
    const { dir, identity } = await setup();
    const before = new CustomAgents(dir);
    const old = registry(identity, before, false);
    expect(before.save(agent, old)).toMatchObject({ status: 200 });
    await old.dispose();

    const custom = new CustomAgents(dir);
    expect(withOpenCode([], identity, custom)).toEqual([]);
    const host = registry(identity, custom);
    const [saved] = custom.list();
    expect(custom.save({ ...agent, name: "Renamed", id: saved!.id, revision: saved!.revision }, host)).toMatchObject({ status: 200 });
    await host.dispose();
  });
});
