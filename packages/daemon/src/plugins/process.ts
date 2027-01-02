/**
 * One running plugin: its own process, in its own process group, so that stopping it also stops
 * whatever it started. Every message from it is checked before use.
 */
import { z } from "zod";
import { ChatSessionProviderSchema } from "@gomsoon/protocol";
import type { ProviderCallbacks, ProviderPrompt } from "../providers/types.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { trackChildGroup, untrackChildGroup } from "../chat/chat-runtime.js";
import { PluginError } from "./errors.js";
import type {
  CallingAgent,
  DaemonMessage,
  HostMessage,
  InterceptHookName,
  ProviderSpec,
  ToolSpec,
} from "./host/messages.js";
import type { PluginLog } from "./logs.js";

export const TOOL_CALL_CEILING_MS = 10 * 60_000;
export const HOOK_CALL_DEFAULT_MS = 2_000;
const INTERCEPT_HOOK_NAMES = new Set<InterceptHookName>([
  "beforePromptSend",
  "beforePermissionPrompt",
  "beforeToolDisplay",
]);
const MAX_TOOLS = 100;
/** The longest message a plugin may send, so that it cannot fill the daemon's memory. */
const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
/** How many messages Gomsoon cannot read a plugin may send before it is stopped. */
const MAX_UNKNOWN_MESSAGES = 100;
/** Calls into Gomsoon served at once: many open files would break the daemon. */
const MAX_CALLS_AT_ONCE = 8;
/**
 * Past any of these the daemon stops reading from the plugin until it has caught up, so that a plugin
 * that asks faster than it is served, or than it reads the answers, cannot fill the daemon's memory.
 */
const MAX_WAITING_CHARS = 8 * 1024 * 1024;
const MAX_UNSENT_CHARS = 8 * 1024 * 1024;
/** What a waiting call costs beyond its message, so that very many small ones are bounded too. */
const CALL_WEIGHT_CHARS = 1_024;
const MAX_DESCRIPTION_CHARS = 4_000;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface PluginTiming {
  callMs: number;
  /** Strict timeout for intercept hooks so a stalled plugin never hangs a turn. */
  hookMs: number;
  /** How long the entry may take. */
  loadMs: number;
  pingMs: number;
  /** How long it may go without answering before it is treated as hung. */
  silenceMs: number;
  /** How long each step of stopping waits. */
  stopStepMs: number;
}

export const DEFAULT_TIMING: PluginTiming = {
  callMs: TOOL_CALL_CEILING_MS,
  hookMs: HOOK_CALL_DEFAULT_MS,
  loadMs: 30_000,
  pingMs: 5_000,
  silenceMs: 30_000,
  stopStepMs: 2_000,
};

export interface PluginProcessOptions {
  id: string;
  directory: string;
  bundle: string;
  log: PluginLog;
  env: NodeJS.ProcessEnv;
  timing?: Partial<PluginTiming>;
  /** Gives up on a plugin that is still loading. */
  signal?: AbortSignal;
  /** Serves a call the plugin makes through `gomsoon`. A thrown error goes back to the plugin. */
  onSdk(method: string, args: unknown): Promise<unknown>;
  onPublish(name: string, payload: unknown): void;
  /** Called once, when it ends without being asked to. */
  onCrash(reason: string): void;
}

/** A call into Gomsoon that has not been served. */
interface Call {
  id: number;
  method: string;
  args: unknown;
  size: number;
  done(): void;
}

interface Lane {
  waiting: Call[];
  serving: number;
  readonly most: number;
}

const providerSpecs = z.array(z.object({
  version: z.literal(1),
  id: z.string().refine(id => ChatSessionProviderSchema.safeParse(id).success),
  capabilities: z.object({ stream: z.literal(true), permission: z.literal(true), cancel: z.literal(true) }).strict(),
  models: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })).optional(),
}).strict()) satisfies z.ZodType<ProviderSpec[]>;

export interface LoadedPlugin {
  providers?: z.infer<typeof providerSpecs>;
  tools: ToolSpec[];
  requests: string[];
  hooks?: InterceptHookName[];
}

/** The host's file next to this one; tests run the TypeScript source. */
function hostEntry(): { file: string; execArgv: string[] } {
  const source = import.meta.url.endsWith(".ts");
  const file = fileURLToPath(new URL(source ? "./host/main.ts" : "./host/main.js", import.meta.url));
  const execArgv = ["--enable-source-maps"];
  if (source) execArgv.push("--experimental-strip-types", "--disable-warning=ExperimentalWarning");
  return { file, execArgv };
}

export function groupAlive(pid: number): boolean {
  // `kill(-0)` and `kill(-1)` would reach Gomsoon itself and everything the user runs.
  if (pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** Process groups that descendants of `pid` made for themselves, while it is still their parent. */
async function groupsBelow(pid: number): Promise<number[]> {
  if (pid <= 1) return [];
  // Looking must never keep the plugin itself from being stopped.
  const table = await new Promise<string>((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid="], { timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }, (error, out) =>
      resolve(error ? "" : out),
    );
  }).catch(() => "");
  const rows = table.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const below = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [child, parent] of rows) {
      if (below.has(parent!) && !below.has(child!)) {
        below.add(child!);
        grew = true;
      }
    }
  }
  // Only a group that one of them leads: such a group holds nothing that is not theirs.
  return rows
    .filter(([child, , group]) => child === group && child !== pid && below.has(child!))
    .map(([child]) => child!);
}

// Not `unref`ed: a daemon that is closing must stay until what the plugin started is gone.
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

export class PluginProcess {
  private static count = 0;
  /** How many plugin processes have not exited, for tests. */
  static get alive(): number {
    return PluginProcess.count;
  }

  private readonly child: ChildProcess;
  private readonly channel: Socket;
  private readonly pid: number;
  private readonly timing: PluginTiming;
  // A timeout rejects the caller but cannot prove the plugin stopped writing.
  private readonly toolReleases = new Map<number, () => void>();
  private readonly turns = new Map<number, ProviderCallbacks>();
  private readonly calls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }
  >();
  private listened = new Set<string>();
  private registeredHooks = new Set<InterceptHookName>();
  private nextId = 1;
  private heardAt = Date.now();
  private checkedAt = Date.now();
  /** The pieces of a message that has not ended yet. */
  private pieces: string[] = [];
  private pieced = 0;
  private unknown = 0;
  private readonly saving = new Set<Promise<void>>();
  /** Its data is read and saved one call at a time, so that the last save asked for is the one kept. */
  private readonly dataCalls: Lane = { waiting: [], serving: 0, most: 1 };
  private readonly otherCalls: Lane = { waiting: [], serving: 0, most: MAX_CALLS_AT_ONCE };
  private waitingChars = 0;
  private watchdog: NodeJS.Timeout | undefined;
  private exited = false;
  private stopping: Promise<void> | null = null;
  private loaded: ((value: LoadedPlugin) => void) | null = null;
  private failedToLoad: ((error: Error) => void) | null = null;
  private ended = false;

  private constructor(private readonly options: PluginProcessOptions) {
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    const host = hostEntry();
    this.child = spawn(process.execPath, [...host.execArgv, host.file], {
      cwd: options.directory,
      env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
      detached: true,
      // Lines of JSON over our own pipe rather than Node's IPC: Node parses IPC messages itself,
      // and a plugin that wrote junk there would throw inside the daemon.
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid ?? 0;
    PluginProcess.count += 1;
    trackChildGroup(this.pid);
    this.child.stdout!.setEncoding("utf8").on("data", (chunk: string) => options.log.write("stdout", chunk));
    this.child.stderr!.setEncoding("utf8").on("data", (chunk: string) => options.log.write("stderr", chunk));
    this.channel = this.child.stdio[3] as Socket;
    this.channel.setEncoding("utf8").on("data", (chunk: string) => this.read(chunk));
    // A broken pipe means the process is going; its exit reports that.
    this.channel.on("error", () => {});
    this.child.on("error", (error) => this.end(`Could not start the plugin: ${error.message}`));
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      PluginProcess.count -= 1;
      const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
      this.end(`The plugin ${how}`);
      // Nothing can be answered any more: let go of what is still waiting.
      this.serveNext();
    });
  }

  /** Runs the plugin's entry. Fails, with the process gone, when the entry fails or takes too long. */
  static async start(options: PluginProcessOptions): Promise<{ process: PluginProcess } & LoadedPlugin> {
    const plugin = new PluginProcess(options);
    try {
      const loaded = await plugin.load();
      return { process: plugin, ...loaded };
    } catch (error) {
      await plugin.stop();
      throw error;
    }
  }

  private load(): Promise<LoadedPlugin> {
    return new Promise<LoadedPlugin>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new PluginError(`The plugin did not finish loading within ${this.timing.loadMs / 1000} s`)),
        this.timing.loadMs,
      );
      this.loaded = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.failedToLoad = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      const given = () => this.failedToLoad?.(new PluginError("The plugin was stopped while it loaded"));
      if (this.options.signal?.aborted) return given();
      this.options.signal?.addEventListener("abort", given, { once: true });
      this.watchdog = setInterval(() => this.check(), this.timing.pingMs);
      this.send({
        type: "start",
        plugin: { id: this.options.id, directory: this.options.directory },
        bundle: this.options.bundle,
      });
    }).finally(() => {
      this.loaded = null;
      this.failedToLoad = null;
    });
  }

  get running(): boolean {
    return !this.ended;
  }

  call(tool: string, input: unknown, agent: CallingAgent, release?: () => void): Promise<unknown> {
    if (this.ended) {
      release?.();
      return Promise.reject(new Error("The plugin is not running"));
    }
    return this.ask((id) => {
      if (release) this.toolReleases.set(id, release);
      return { type: "call", id, tool, input, agent };
    }, `${tool} took longer than 10 minutes`);
  }

  async runTurn(provider: string, prompt: ProviderPrompt, callbacks: ProviderCallbacks): Promise<void> {
    const { signal } = callbacks;
    signal.throwIfAborted();
    if (this.ended) throw new Error("The plugin is not running");
    const id = this.nextId++;
    const cancel = () => {
      this.turns.delete(id);
      this.send({ type: "cancel", id });
      // Discard late events, but hold the chat until run() has finished its cleanup.
      const pending = this.calls.get(id);
      if (pending) {
        pending.timer = setTimeout(() => this.end("The plugin did not stop a cancelled turn"), this.timing.stopStepMs);
      }
    };
    this.turns.set(id, callbacks);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await new Promise<unknown>((resolve, reject) => {
        this.calls.set(id, { resolve, reject });
        this.send({ type: "turn", id, provider, prompt });
      });
    } finally {
      signal.removeEventListener("abort", cancel);
      this.turns.delete(id);
      this.calls.delete(id);
    }
  }

  request(name: string, input: unknown): Promise<unknown> {
    return this.ask((id) => ({ type: "request", id, name, input }), `The request ${name} took longer than 10 minutes`);
  }

  hasHook(name: InterceptHookName): boolean {
    return !this.ended && this.registeredHooks.has(name);
  }

  invokeHook(name: InterceptHookName, context: unknown): Promise<unknown> {
    return this.ask(
      (id) => ({ type: "hook", id, name, context }),
      `The hook ${name} timed out after ${this.timing.hookMs} ms`,
      this.timing.hookMs,
    );
  }

  /** Passes an event on, if the plugin listens to it. */
  emit(name: string, payload: unknown): void {
    if (this.listened.has(name)) this.send({ type: "event", name, payload });
  }

  /** Asks it to stop, then stops its whole process group. Resolves once all of it is gone. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.ended = true;
      this.finish("The plugin stopped");
      // Only its saves are still wanted. Dropping the rest lets a save it makes while cleaning up be read.
      for (const call of this.otherCalls.waiting.splice(0)) this.refuse(call);
      this.serveNext();
      const step = this.timing.stopStepMs;
      // Looked up first: once the plugin has gone, what it started is no longer known as its own.
      const apart = this.exited ? [] : await groupsBelow(this.pid);
      this.send({ type: "stop" });
      await waitUntil(() => this.exited, step);
      const groups = [this.pid, ...apart];
      const gone = () => groups.every((group) => !groupAlive(group));
      if (!gone()) {
        for (const group of groups) signalGroup(group, "SIGTERM");
        if (!(await waitUntil(gone, step))) {
          for (const group of groups) signalGroup(group, "SIGKILL");
          await waitUntil(gone, 1_000);
        }
      }
      await waitUntil(() => this.exited, 1_000);
      // What it sent before it went may still be in the pipe, saves among it: read to the end.
      const read = () => this.channel.readableEnded || this.channel.destroyed;
      while (!read() || this.saving.size > 0) {
        await Promise.allSettled(this.saving);
        if (!(await waitUntil(() => read() || this.saving.size > 0, 1_000))) break;
      }
      if (gone()) {
        for (const release of this.toolReleases.values()) release();
        this.toolReleases.clear();
      }
      untrackChildGroup(this.pid);
      this.options.log.flush();
    })();
    return this.stopping;
  }

  private ask(message: (id: number) => DaemonMessage, timeout: string, timeoutMs = this.timing.callMs): Promise<unknown> {
    if (this.ended) return Promise.reject(new Error("The plugin is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        this.send({ type: "cancel", id });
        reject(new Error(timeout));
      }, timeoutMs);
      timer.unref();
      this.calls.set(id, { resolve, reject, timer });
      this.send(message(id));
    });
  }

  private send(message: DaemonMessage): void {
    if (this.exited || !this.channel.writable) return;
    // Looked at again after every write: one large answer taken is room for the next call, long before
    // the whole buffer is empty.
    this.channel.write(`${JSON.stringify(message)}\n`, (error) => {
      // While the daemon is not reading, taking what it was sent is the plugin's only sign of life.
      if (!error && this.channel.isPaused()) this.heardAt = Date.now();
      this.serveNext();
    });
  }

  private read(chunk: string): void {
    let from = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", from)) {
      this.pieces.push(chunk.slice(from, end));
      const line = this.pieces.join("");
      this.pieces = [];
      this.pieced = 0;
      from = end + 1;
      if (line.length > MAX_MESSAGE_CHARS) return this.overflow();
      let data: unknown;
      try {
        data = JSON.parse(line);
      } catch {
        data = undefined;
      }
      try {
        this.receive(data, line.length);
      } catch (error) {
        // Whatever a message sets off must not reach the daemon as an uncaught error.
        console.error(`[gomsoon] plugin ${this.options.id} sent a message that failed:`, error);
        this.end("The plugin sent a message Gomsoon could not handle");
      }
      if (this.unknown > MAX_UNKNOWN_MESSAGES) return this.channel.destroy() as unknown as void;
    }
    const rest = chunk.slice(from);
    this.pieces.push(rest);
    this.pieced += rest.length;
    if (this.pieced > MAX_MESSAGE_CHARS) this.overflow();
  }

  private overflow(): void {
    this.pieces = [];
    this.pieced = 0;
    this.end(`The plugin sent a message larger than ${MAX_MESSAGE_CHARS / 1024 / 1024} MB and was stopped`);
    this.channel.destroy();
  }

  private check(): void {
    const now = Date.now();
    // A long gap between two checks is the daemon's own pause, as when the computer slept, and the
    // plugin was paused with it.
    if (now - this.checkedAt > this.timing.pingMs + 2_000) this.heardAt = now;
    this.checkedAt = now;
    // While the daemon is not reading, no answer can arrive. With little left to send it is the
    // daemon that is behind; otherwise `send` hears whether the plugin is still taking it.
    if (this.channel.isPaused() && this.channel.writableLength <= MAX_UNSENT_CHARS) this.heardAt = now;
    if (now - this.heardAt > this.timing.silenceMs) {
      this.options.log.system(`The plugin did not answer for ${this.timing.silenceMs / 1000} s and was stopped`);
      this.end("The plugin stopped answering");
      return;
    }
    this.send({ type: "ping" });
  }

  /** It ended by itself, or must be ended: report it once and make sure nothing of it is left. */
  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.options.log.system(reason);
    this.finish(reason);
    const loading = this.failedToLoad;
    this.stop().catch((error: unknown) => console.error(`[gomsoon] plugin ${this.options.id} could not be stopped:`, error));
    if (loading) loading(new PluginError(reason));
    else this.options.onCrash(reason);
  }

  private finish(reason: string): void {
    clearInterval(this.watchdog);
    for (const pending of this.calls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.calls.clear();
  }

  private receive(data: unknown, size: number): void {
    const message = parseHostMessage(data);
    if (!message) {
      // Junk is no sign of life, and a stream of it would keep the daemon busy.
      if ((data as { type?: unknown } | undefined)?.type === "ready") {
        this.failedToLoad?.(new PluginError("The plugin declared providers, tools or requests Gomsoon cannot accept"));
      }
      this.unknown += 1;
      if (this.unknown > MAX_UNKNOWN_MESSAGES) {
        this.end("The plugin kept sending messages Gomsoon does not know");
      } else {
        this.options.log.system("The plugin sent a message Gomsoon does not know; it was ignored");
      }
      return;
    }
    this.heardAt = Date.now();
    switch (message.type) {
      case "ready": {
        const problem = checkTools(message.tools);
        if (problem) {
          this.failedToLoad?.(new PluginError(problem));
          return;
        }
        if (message.hooks) this.registeredHooks = new Set(message.hooks);
        this.loaded?.({
          tools: message.tools,
          requests: message.requests,
          providers: message.providers,
          hooks: message.hooks,
        });
        return;
      }
      case "failed":
        this.failedToLoad?.(new PluginError(message.error));
        return;
      case "delta":
        if (this.calls.has(message.id)) this.turns.get(message.id)?.write(message.text);
        return;
      case "permission": {
        const turn = this.turns.get(message.turn);
        if (!turn || !this.calls.has(message.turn)) return;
        void turn.requestPermission(message.tool, message.input).catch(() => false).then(value => {
          if (this.calls.has(message.turn)) this.send({ type: "reply", id: message.id, ok: true, value });
        });
        return;
      }
      case "result": {
        this.toolReleases.get(message.id)?.();
        this.toolReleases.delete(message.id);
        const pending = this.calls.get(message.id);
        if (!pending) return;
        this.calls.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(new Error(message.error));
        return;
      }
      case "sdk":
        this.serveSoon(message.id, message.method, message.args, size);
        return;
      case "listen":
        this.listened = new Set(message.events);
        return;
      case "hooks":
        this.registeredHooks = new Set(message.hooks);
        return;
      case "publish":
        if (!this.ended) this.options.onPublish(message.name, message.payload);
        return;
      case "pong":
      case "stopped":
        return;
    }
  }

  private serveSoon(id: number, method: string, args: unknown, size: number): void {
    const data = method.startsWith("storage.");
    let done!: () => void;
    const served = new Promise<void>((resolve) => (done = resolve));
    const call: Call = { id, method, args, size: size + CALL_WEIGHT_CHARS, done };
    this.waitingChars += call.size;
    // While it cleans up a plugin may still save its data; nothing else is done for it any more.
    if (this.ended && !data) return this.refuse(call);
    if (data) {
      this.saving.add(served);
      void served.then(() => this.saving.delete(served));
    }
    (data ? this.dataCalls : this.otherCalls).waiting.push(call);
    this.serveNext();
  }

  private refuse(call: Call): void {
    this.send({ type: "reply", id: call.id, ok: false, error: "The plugin is stopping" });
    this.release(call);
  }

  private release(call: Call): void {
    this.waitingChars -= call.size;
    call.done();
  }

  private serveNext(): void {
    for (const lane of [this.dataCalls, this.otherCalls]) {
      while (lane.serving < lane.most && !this.backedUp) {
        const call = lane.waiting.shift();
        if (!call) break;
        lane.serving += 1;
        void this.serve(call).then(() => {
          lane.serving -= 1;
          this.release(call);
          this.serveNext();
        });
      }
    }
    const full = this.waitingChars > MAX_WAITING_CHARS || this.backedUp;
    if (full && !this.exited) this.channel.pause();
    else this.channel.resume();
  }

  /** Whether answers are piling up unread. */
  private get backedUp(): boolean {
    return !this.exited && this.channel.writableLength > MAX_UNSENT_CHARS;
  }

  private async serve({ id, method, args }: Call): Promise<void> {
    try {
      // Once it has gone nobody waits for an answer, but what it asked to have saved is still saved.
      if (this.exited && (method === "storage.get" || !method.startsWith("storage."))) return;
      const value = await this.options.onSdk(method, args);
      this.send({ type: "reply", id, ok: true, value });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.send({ type: "reply", id, ok: false, error: text.slice(0, 2_000) || "Failed" });
    }
  }
}

function checkTools(tools: ToolSpec[]): string | null {
  if (tools.length > MAX_TOOLS) return `A plugin may add at most ${MAX_TOOLS} tools`;
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) return `The tool ${tool.name} was added twice`;
    seen.add(tool.name);
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

function parseTool(value: unknown): ToolSpec | null {
  if (!isRecord(value)) return null;
  const { name, description, inputSchema, access } = value;
  if (!isText(name, 64) || !TOOL_NAME.test(name)) return null;
  if (!isText(description, MAX_DESCRIPTION_CHARS) || !description.trim()) return null;
  if (!isRecord(inputSchema) || inputSchema["type"] !== "object") return null;
  if (access !== "read" && access !== "write") return null;
  return { name, description, inputSchema, access };
}

/** The message, or null when it is not one the host sends. */
export function parseHostMessage(data: unknown): HostMessage | null {
  if (!isRecord(data)) return null;
  switch (data["type"]) {
    case "delta":
      return isId(data["id"]) && typeof data["text"] === "string"
        ? { type: "delta", id: data["id"], text: data["text"] } : null;
    case "permission": {
      const { id, turn, tool, input } = data;
      return isId(id) && isId(turn) && isText(tool, 128) && tool.trim() && isRecord(input)
        ? { type: "permission", id, turn, tool, input } : null;
    }
    case "ready": {
      const specs = providerSpecs.optional().safeParse(data["providers"]);
      if (!specs.success) return null;
      const { tools, requests } = data;
      if (!Array.isArray(tools) || tools.length > MAX_TOOLS * 2 || !Array.isArray(requests)) return null;
      const parsed = tools.map(parseTool);
      if (parsed.some((tool) => tool === null)) return null;
      if (requests.length > 1_000 || !requests.every((name) => isText(name, 64) && NAME.test(name))) {
        return null;
      }
      const hooks = data["hooks"];
      if (
        hooks !== undefined &&
        (!Array.isArray(hooks) ||
          hooks.length > 10 ||
          !hooks.every((hook) => typeof hook === "string" && INTERCEPT_HOOK_NAMES.has(hook as InterceptHookName)))
      ) {
        return null;
      }
      return {
        type: "ready",
        providers: specs.data,
        tools: parsed as ToolSpec[],
        requests: requests as string[],
        ...(hooks ? { hooks: hooks as InterceptHookName[] } : {}),
      };
    }
    case "failed":
      return typeof data["error"] === "string"
        ? { type: "failed", error: data["error"].slice(0, 2_000) || "The plugin failed to start" }
        : null;
    case "result": {
      if (!isId(data["id"])) return null;
      if (data["ok"] === true) return { type: "result", id: data["id"], ok: true, value: data["value"] };
      if (data["ok"] === false && typeof data["error"] === "string") {
        return { type: "result", id: data["id"], ok: false, error: data["error"].slice(0, 4_000) };
      }
      return null;
    }
    case "sdk":
      return isId(data["id"]) && isText(data["method"], 64)
        ? { type: "sdk", id: data["id"], method: data["method"], args: data["args"] }
        : null;
    case "listen": {
      const events = data["events"];
      return Array.isArray(events) && events.length <= 20 && events.every((event) => isText(event, 64))
        ? { type: "listen", events: events as string[] }
        : null;
    }
    case "hooks": {
      const hooks = data["hooks"];
      return Array.isArray(hooks) &&
        hooks.length <= 10 &&
        hooks.every((hook) => typeof hook === "string" && INTERCEPT_HOOK_NAMES.has(hook as InterceptHookName))
        ? { type: "hooks", hooks: hooks as InterceptHookName[] }
        : null;
    }
    case "publish":
      return isText(data["name"], 64) && NAME.test(data["name"])
        ? { type: "publish", name: data["name"], payload: data["payload"] }
        : null;
    case "pong":
      return { type: "pong" };
    case "stopped":
      return { type: "stopped" };
    default:
      return null;
  }
}
