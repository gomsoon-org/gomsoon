/**
 * The process one plugin runs in. The daemon starts it with a pipe on fd 3 and sends `start`;
 * this file loads the compiled plugin, hands it the `gomsoon` object and relays calls both ways.
 * The daemon trusts nothing that arrives from here, so this file only has to serve plugins that
 * behave.
 *
 * It imports nothing from the daemon but types, so that tests can run it as TypeScript directly.
 */
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import type { ProviderCallbacks, ProviderPrompt } from "../../providers/types.js";
import type {
  CallingAgent,
  DaemonMessage,
  HostMessage,
  InterceptHookName,
  ProviderSpec,
  ToolSpec,
} from "./messages.js";

/** Where the compiled plugin finds the daemon's zod; see compile.ts. */
const HOST_ZOD = Symbol.for("gomsoon.host.zod");
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const REQUEST_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const EVENTS = new Set([
  "agent.turn.finished",
  "agent.permission.requested",
  "agent.permission.resolved",
  "schedule.run.finished",
]);
const HOOK_NAMES = new Set<InterceptHookName>([
  "beforePromptSend",
  "beforePermissionPrompt",
  "beforeToolDisplay",
]);
const CLEANUP_MS = 2_000;
/** Larger values are refused here, with a reason; the daemon stops a plugin that sends more. */
const MAX_VALUE_CHARS = 4 * 1024 * 1024;
// The daemon enforces these two as well; said here, the plugin learns which tool is wrong.
const MAX_TOOLS = 100;
const MAX_DESCRIPTION_CHARS = 4_000;

type Listener = (payload: unknown) => unknown;
type HookHandler = (context: unknown, signal: AbortSignal) => unknown;
type Cleanup = () => unknown;
interface ZodLike {
  safeParseAsync(value: unknown): Promise<
    | { success: true; data: unknown }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } }
  >;
}
interface Tool {
  spec: ToolSpec;
  input: ZodLike;
  run: (input: unknown, call: { agent: CallingAgent; signal: AbortSignal }) => unknown;
}

type Provider = ProviderSpec & { run(turn: ProviderPrompt & ProviderCallbacks): Promise<void> };
const providers = new Map<string, Provider>();
const tools = new Map<string, Tool>();
const handlers = new Map<string, (input: unknown) => unknown>();
const listeners = new Map<string, Set<Listener>>();
const hookHandlers = new Map<InterceptHookName, Set<HookHandler>>();
const running = new Map<number, AbortController>();
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let nextId = 1;
let loading = true;
let cleanup: Cleanup | null = null;
let stopping: Promise<void> | null = null;

const channel = new Socket({ fd: 3, readable: true, writable: true });

function send(message: HostMessage): void {
  if (!channel.writable) return;
  try {
    channel.write(`${JSON.stringify(message)}\n`);
  } catch (error) {
    console.error("[gomsoon] a message to Gomsoon could not be sent:", error);
  }
}

/** The value as JSON would carry it. Throws for a value JSON cannot hold. */
function asJson(value: unknown, what: string): unknown {
  if (value === undefined) return null;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) throw new Error(`${what} is not JSON`);
  if (text.length > MAX_VALUE_CHARS) throw new Error(`${what} is larger than ${MAX_VALUE_CHARS / 1024 / 1024} MB`);
  return JSON.parse(text) as unknown;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function call(method: string, args: unknown): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    try {
      send({ type: "sdk", id, method, args: asJson(args, "The argument") });
    } catch (error) {
      waiting.delete(id);
      reject(error as Error);
    }
  });
}

function addTool(tool: Record<string, unknown>, z: { toJSONSchema: (schema: unknown, options: object) => unknown }): void {
  if (!loading) throw new Error("Add tools while the plugin's entry runs");
  const name = tool["name"];
  if (typeof name !== "string" || name.length > 64 || !TOOL_NAME.test(name)) {
    throw new Error(`"${String(name)}" is not a valid tool name: use lower case letters, digits and _`);
  }
  if (tools.has(name)) throw new Error(`The tool ${name} was added twice`);
  const description = tool["description"];
  if (typeof description !== "string" || !description.trim()) {
    throw new Error(`The tool ${name} needs a description`);
  }
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`The description of the tool ${name} is longer than ${MAX_DESCRIPTION_CHARS} characters`);
  }
  if (tools.size >= MAX_TOOLS) throw new Error(`A plugin may add at most ${MAX_TOOLS} tools`);
  const input = tool["input"] as ZodLike | undefined;
  if (typeof input?.safeParseAsync !== "function") throw new Error(`The tool ${name} needs a zod input`);
  const run = tool["run"];
  if (typeof run !== "function") throw new Error(`The tool ${name} needs a run function`);
  const access = tool["access"] ?? "write";
  if (access !== "read" && access !== "write") throw new Error(`The tool ${name} has an unknown access`);
  const schema = z.toJSONSchema(input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  if (schema["type"] !== "object") throw new Error(`The input of the tool ${name} must be a z.object`);
  delete schema["$schema"];
  openExtraKeys(schema);
  tools.set(name, {
    spec: { name, description: description.trim(), inputSchema: schema, access },
    input,
    run: run as Tool["run"],
  });
}

/** zod writes "extra keys are fine" as a schema for them; Gomsoon's own check wants `true`. */
function openExtraKeys(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  const extra = record["additionalProperties"];
  if (typeof extra === "object" && extra !== null && ("properties" in record || !Object.keys(extra).length)) {
    record["additionalProperties"] = true;
  }
  Object.values(record).forEach(openExtraKeys);
}

function on(event: unknown, listener: unknown): () => void {
  if (typeof event !== "string" || !EVENTS.has(event)) throw new Error(`Unknown event: ${String(event)}`);
  if (typeof listener !== "function") throw new Error("A listener must be a function");
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
    send({ type: "listen", events: [...listeners.keys()] });
  }
  set.add(listener as Listener);
  return () => {
    set.delete(listener as Listener);
    if (set.size === 0 && listeners.get(event) === set) {
      listeners.delete(event);
      send({ type: "listen", events: [...listeners.keys()] });
    }
  };
}

function registerHook(name: InterceptHookName, handler: unknown): () => void {
  if (!HOOK_NAMES.has(name)) throw new Error(`Unknown hook: ${String(name)}`);
  if (typeof handler !== "function") throw new Error("A hook handler must be a function");
  let set = hookHandlers.get(name);
  if (!set) {
    set = new Set();
    hookHandlers.set(name, set);
    send({ type: "hooks", hooks: [...hookHandlers.keys()] });
  }
  set.add(handler as HookHandler);
  return () => {
    set.delete(handler as HookHandler);
    if (set.size === 0 && hookHandlers.get(name) === set) {
      hookHandlers.delete(name);
      send({ type: "hooks", hooks: [...hookHandlers.keys()] });
    }
  };
}

async function runHook(name: InterceptHookName, context: unknown, signal: AbortSignal): Promise<unknown> {
  const registered = [...(hookHandlers.get(name) ?? [])];
  if (registered.length === 0) return null;
  if (name === "beforePromptSend") {
    const base = (context ?? {}) as Record<string, unknown>;
    let currentPrompt = typeof base["prompt"] === "string" ? base["prompt"] : "";
    for (const fn of registered) {
      if (signal.aborted) break;
      const res = (await fn({ ...base, prompt: currentPrompt }, signal)) as Record<string, unknown> | null | undefined;
      if (res && typeof res === "object") {
        if (typeof res["prompt"] === "string") currentPrompt = res["prompt"];
        if (res["block"] === true) {
          return {
            prompt: currentPrompt,
            block: true,
            ...(typeof res["reason"] === "string" ? { reason: res["reason"] } : {}),
          };
        }
      }
    }
    return { prompt: currentPrompt };
  }
  if (name === "beforePermissionPrompt") {
    const notes: string[] = [];
    for (const fn of registered) {
      if (signal.aborted) break;
      const res = (await fn(context, signal)) as Record<string, unknown> | null | undefined;
      if (res && typeof res === "object") {
        if (typeof res["note"] === "string" && res["note"].trim()) notes.push(res["note"].trim());
        if (res["action"] === "deny") {
          return {
            action: "deny",
            ...(typeof res["reason"] === "string" ? { reason: res["reason"] } : {}),
            ...(notes.length ? { note: notes.join("\n") } : {}),
          };
        }
      }
    }
    return notes.length ? { note: notes.join("\n") } : null;
  }
  if (name === "beforeToolDisplay") {
    const base = (context ?? {}) as Record<string, unknown>;
    const toolCall = { ...((base["toolCall"] ?? {}) as Record<string, unknown>) };
    const merged: Record<string, unknown> = {};
    for (const fn of registered) {
      if (signal.aborted) break;
      const res = (await fn({ ...base, toolCall }, signal)) as Record<string, unknown> | null | undefined;
      if (res && typeof res === "object") {
        for (const key of ["title", "summary", "badge", "collapsed", "hidden"] as const) {
          if (res[key] !== undefined) {
            merged[key] = res[key];
            toolCall[key] = res[key];
          }
        }
      }
    }
    return Object.keys(merged).length ? merged : null;
  }
  return null;
}

function gomsoonFor(plugin: { id: string; directory: string }, z: Parameters<typeof addTool>[1]) {
  return Object.freeze({
    plugin: Object.freeze({ ...plugin }),
    tools: Object.freeze({ add: (tool: Record<string, unknown>) => addTool(tool, z) }),
    requests: Object.freeze({
      handle(name: unknown, handler: unknown) {
        if (typeof name !== "string" || !REQUEST_NAME.test(name)) {
          throw new Error(`"${String(name)}" is not a valid request name`);
        }
        if (typeof handler !== "function") throw new Error("A request handler must be a function");
        handlers.set(name, handler as (input: unknown) => unknown);
      },
    }),
    publish(name: unknown, payload?: unknown) {
      if (typeof name !== "string" || !REQUEST_NAME.test(name)) {
        throw new Error(`"${String(name)}" is not a valid event name`);
      }
      send({ type: "publish", name, payload: asJson(payload, "The payload") });
    },
    on,
    hooks: Object.freeze({
      beforePromptSend: (handler: unknown) => registerHook("beforePromptSend", handler),
      beforePermissionPrompt: (handler: unknown) => registerHook("beforePermissionPrompt", handler),
      beforeToolDisplay: (handler: unknown) => registerHook("beforeToolDisplay", handler),
    }),
    storage: Object.freeze({
      get: (name: string) => call("storage.get", { name }),
      set: (name: string, value: unknown) => call("storage.set", { name, value }).then(() => undefined),
      delete: (name: string) => call("storage.delete", { name }).then(() => undefined),
    }),
    agents: Object.freeze({
      list: () => call("agents.list", {}),
      start: (input: unknown) => call("agents.start", input),
      note: (agentId: string, note: object) => call("agents.note", { ...note, agentId }).then(() => undefined),
    }),
    workspaces: Object.freeze({
      list: () => call("workspaces.list", {}),
      add: (input: unknown) => call("workspaces.add", input),
    }),
    providers: Object.freeze({
      list: () => call("providers.list", {}),
      add(provider: Provider) {
        if (!loading || typeof provider.run !== "function") throw new Error("Register a provider with run during startup");
        if (providers.has(provider.id)) throw new Error("Duplicate provider " + provider.id);
        providers.set(provider.id, { ...provider, run: provider.run.bind(provider) });
      },
    }),
    notify: (notification: unknown) => call("notify", notification),
  });
}

async function start(plugin: { id: string; directory: string }, bundle: string): Promise<void> {
  const z = (await import("zod")) as unknown as Parameters<typeof addTool>[1];
  (globalThis as Record<symbol, unknown>)[HOST_ZOD] = z;
  const loaded = (await import(pathToFileURL(bundle).href)) as { default?: unknown };
  const entry = loaded.default;
  if (typeof entry !== "function") throw new Error("The entry must export a function by default");
  const result: unknown = await entry(gomsoonFor(plugin, z));
  if (typeof result === "function") cleanup = result as Cleanup;
  loading = false;
  send({
    type: "ready",
    providers: [...providers.values()].map(({ run, ...spec }) => spec),
    tools: [...tools.values()].map((tool) => tool.spec),
    requests: [...handlers.keys()],
    hooks: [...hookHandlers.keys()],
  });
}

async function answer(id: number, work: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const value = asJson(await work(controller.signal), "The result");
    send({ type: "result", id, ok: true, value });
  } catch (error) {
    send({ type: "result", id, ok: false, error: message(error) || "Failed" });
  } finally {
    running.delete(id);
  }
}

async function runTool(name: string, input: unknown, agent: CallingAgent, signal: AbortSignal) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const parsed = await tool.input.safeParseAsync(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `'${issue.path.map(String).join(".")}': ` : "";
    throw new Error(`${where}${issue?.message ?? "Invalid arguments"}`);
  }
  return tool.run(parsed.data, { agent: Object.freeze({ ...agent }), signal });
}

function stop(): Promise<void> {
  stopping ??= (async () => {
    for (const controller of running.values()) controller.abort();
    const done = cleanup;
    cleanup = null;
    if (done) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.resolve()
          .then(done)
          .catch((error: unknown) => console.error("[gomsoon] the plugin's cleanup failed:", error)),
        new Promise((resolve) => (timer = setTimeout(resolve, CLEANUP_MS))),
      ]);
      clearTimeout(timer);
    }
  })();
  return stopping;
}

/** Leaves once what the plugin printed and said has been handed on. */
function leave(): void {
  channel.write("", () => process.stdout.write("", () => process.stderr.write("", () => process.exit(0))));
}

function onMessage(data: DaemonMessage): void {
  switch (data.type) {
    case "start":
      start(data.plugin, data.bundle).catch((error: unknown) => {
        if (error instanceof Error && error.stack) console.error(error.stack);
        send({ type: "failed", error: message(error) || "The plugin failed to start" });
      });
      return;
    case "turn":
      void answer(data.id, async (signal) => {
        const provider = providers.get(data.provider);
        if (!provider) throw new Error("Unknown provider");
        const pending = new Set<number>();
        const clear = () => {
          for (const id of pending) {
            waiting.get(id)?.resolve(false);
            waiting.delete(id);
          }
          pending.clear();
        };
        signal.addEventListener("abort", clear, { once: true });
        try {
          await provider.run({
            ...data.prompt, signal,
            write(text) {
              if (!signal.aborted) send({ type: "delta", id: data.id, text });
            },
            requestPermission(tool, input) {
              if (signal.aborted || !running.has(data.id)) return Promise.resolve(false);
              const args = asJson(input, "Permission input");
              if (!tool?.trim() || tool.length > 128 || !args || typeof args !== "object" || Array.isArray(args)) {
                throw new Error("A permission needs a tool name and a JSON input object");
              }
              const id = nextId++;
              return new Promise<boolean>((resolve, reject) => {
                pending.add(id);
                waiting.set(id, { resolve(value) { pending.delete(id); resolve(value === true); }, reject });
                send({ type: "permission", id, turn: data.id, tool, input: args as Record<string, unknown> });
              });
            },
          });
        } finally {
          clear();
        }
      });
      return;
    case "call":
      void answer(data.id, (signal) => runTool(data.tool, data.input, data.agent, signal));
      return;
    case "request":
      void answer(data.id, async () => {
        const handler = handlers.get(data.name);
        if (!handler) throw new Error(`Unknown request: ${data.name}`);
        return handler(data.input);
      });
      return;
    case "hook":
      void answer(data.id, (signal) => runHook(data.name, data.context, signal));
      return;
    case "cancel":
      running.get(data.id)?.abort();
      return;
    case "event":
      for (const listener of listeners.get(data.name) ?? []) {
        Promise.resolve()
          .then(() => listener(data.payload))
          .catch((error: unknown) => console.error(`[gomsoon] a ${data.name} listener failed:`, error));
      }
      return;
    case "reply": {
      const pending = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.ok) pending?.resolve(data.value);
      else pending?.reject(new Error(data.error));
      return;
    }
    case "ping":
      send({ type: "pong" });
      return;
    case "stop":
      void stop().then(() => {
        send({ type: "stopped" });
        leave();
      });
      return;
  }
}

// Set so that the app's own binary runs this file as Node; programs the plugin starts must not
// inherit it.
delete process.env["ELECTRON_RUN_AS_NODE"];
let unread = "";
channel.setEncoding("utf8").on("data", (chunk: string) => {
  const lines = (unread + chunk).split("\n");
  unread = lines.pop()!;
  for (const line of lines) onMessage(JSON.parse(line) as DaemonMessage);
});
// Without Gomsoon there is nobody to serve.
channel.on("error", () => {});
channel.on("close", () => {
  void stop().then(() => {
    // Nobody else is left to stop what the plugin started: its whole group goes, this with it.
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      // Not the leader of a group.
    }
    process.exit(0);
  });
});
process.on("unhandledRejection", (reason) => {
  console.error("[gomsoon] unhandled rejection in the plugin:", reason);
});
