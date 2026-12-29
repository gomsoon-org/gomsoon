import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ModelDescriptorSchema } from "@gomsoon/protocol";
import { ProviderAdapterError } from "./errors.js";
import { createProviderEnv, isRecord, resolveExecutablePath, resolveProviderCommand } from "./launch-config.js";
import { claimedByAnotherSource } from "./mistral-vibe.js";
import { NdjsonProcessClient } from "./ndjson-rpc.js";
import type { ProviderAdapter, ProviderLaunchSpec } from "./types.js";
import type { NativeTurn } from "./types.js";

type Turn = NativeTurn & { images?: unknown[] };
type Row = Record<string, unknown>;
const source = "gomsoon:pi";
const login = "No Pi models are configured. Run /login in Pi on the host or configure a model API key.";
const setup = "Install @earendil-works/pi-coding-agent on the host and check that pi is on PATH.";
const ready = "gomsoon-pi-ask-v1";

// Pi itself does not prompt before tool calls. Require the extension handshake on every launch.
const extension = `export default function(pi) {
  pi.on("session_start", async (_, ctx) => ctx.ui.notify("${ready}"));
  pi.on("tool_call", async (event, ctx) => {
    try {
      if (await ctx.ui.confirm(event.toolName, JSON.stringify(event.input))) return;
    } catch {}
    return { block: true, reason: "Permission denied" };
  });
}`;

export function isHostPi(agent: { executable: string; env: Record<string, unknown> }) {
  return basename(agent.executable) === "pi" && !Object.keys(agent.env).length;
}

export function withPi(
  entries: readonly { source: string; adapter: ProviderAdapter }[] = [],
  directory?: string,
  custom?: { runsPi(): boolean },
) {
  return entries.some((e) => e.adapter.id === "pi") ||
    custom?.runsPi() ||
    claimedByAnotherSource(directory, "pi", source)
    ? entries
    : [...entries, { source, adapter: piAdapter }];
}

function key(model: unknown) {
  if (isRecord(model) && typeof model.provider === "string" && typeof model.id === "string")
    return model.provider + "/" + model.id;
  return undefined;
}

function levels(model: Row) {
  const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : {};
  return !model.reasoning
    ? []
    : ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter(
        (l) => map[l] !== null && (!["xhigh", "max"].includes(l) || map[l] !== undefined),
      );
}

function failure(message: unknown) {
  if (
    typeof message === "string" &&
    /no api key|unauthorized|authentication|invalid api key|401|not logged in/i.test(message)
  )
    return new ProviderAdapterError({
      provider: "pi",
      code: "auth_required",
      message: "Sign in again with /login in Pi on the host.",
    });
  return new Error("Pi failed to complete the request. Check the model and Pi configuration on the host.");
}

class PiRpc {
  private seq = 0;
  private ready = false;
  constructor(
    private client: NdjsonProcessClient,
    private signal: AbortSignal,
    private turn?: Turn,
  ) {}

  async next(signal: AbortSignal, responseId?: string) {
    for (;;) {
      signal.throwIfAborted();
      const event = await this.client.waitForMessage(
        (event) =>
          !responseId ||
          event.type === "extension_ui_request" ||
          (event.type === "response" && event.id === responseId),
        signal,
      );
      if (event.type !== "extension_ui_request") return event;
      if (event.method === "notify" && event.message === ready) this.ready = true;
      if (event.method === "confirm" && typeof event.title === "string" && typeof event.message === "string") {
        const confirmed = this.ready && !!this.turn && (await this.turn.approve(event.title, event.message, event.id));
        signal.throwIfAborted();
        this.client.sendRaw({ type: "extension_ui_response", id: event.id, confirmed });
      } else if (["input", "select", "editor", "confirm"].includes(String(event.method))) {
        this.client.sendRaw({ type: "extension_ui_response", id: event.id, cancelled: true });
      }
    }
  }

  async request(type: string, params: Row = {}, signal = this.signal): Promise<Row> {
    signal.throwIfAborted();
    const id = String(++this.seq);
    this.client.sendRaw({ id, type, ...params });
    for (;;) {
      const msg = await this.next(signal, id);
      if (msg.type !== "response" || msg.id !== id || msg.command !== type) continue;
      if (!msg.success) throw failure(msg.error);
      return isRecord(msg.data) ? msg.data : {};
    }
  }

  async open() {
    const state = await this.request("get_state");
    if (this.turn && !this.ready) throw new Error("Pi did not load the permission extension. Update Pi and try again.");
    const { models } = await this.request("get_available_models");
    if (!Array.isArray(models)) throw new Error("Update Pi to a compatible RPC version.");
    const available = models.filter(isRecord).filter((m) => key(m));
    if (!available.length) throw new ProviderAdapterError({ provider: "pi", code: "auth_required", message: login });
    return { state, available };
  }
}

async function connect<T>(
  spec: ProviderLaunchSpec,
  cwd: string,
  signal: AbortSignal,
  run: (rpc: PiRpc, binary: string) => Promise<T>,
  turn?: Turn,
) {
  const binary = await resolveExecutablePath(spec.command, spec.env);
  if (!binary) throw new ProviderAdapterError({ provider: "pi", code: "binary_not_found", message: setup });
  const dir = await mkdtemp(join(tmpdir(), "gomsoon-pi-"));
  try {
    const args = [...spec.args];
    if (turn) {
      const path = join(dir, "ask.mjs");
      await writeFile(path, extension);
      args.push("--extension", path);
      if (turn.nativeId) args.push("--session", turn.nativeId);
    } else args.push("--no-session");
    signal.throwIfAborted();
    const client = new NdjsonProcessClient({ provider: "pi", command: binary, args, cwd, env: spec.env });
    try {
      return await run(new PiRpc(client, signal, turn), binary);
    } catch (error) {
      if (error instanceof ProviderAdapterError && error.code !== "auth_required")
        throw new Error("Pi RPC stopped or timed out. Check the host version and session. " + setup);
      throw error;
    } finally {
      if (turn?.signal.aborted && client.child.stdin.writable) {
        try {
          client.sendRaw({ type: "abort" });
        } catch {
          /* Already closed. */
        }
        await Promise.race([
          new Promise((resolve) => client.child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, turn.interruptGraceMs).unref()),
        ]);
      }
      await client.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const piAdapter: ProviderAdapter = {
  id: "pi",
  displayName: "Pi",
  buildLaunchSpec({ config, baseEnv, model, reasoningEffort, modeId }) {
    if (modeId && modeId !== "ask") throw new Error("Pi requires Ask first.");
    const { binary, prefixArgs } = resolveProviderCommand("pi", config);
    return {
      provider: "pi",
      command: binary,
      args: [...prefixArgs, "--mode", "rpc"],
      env: createProviderEnv("pi", config, { baseEnv }),
      model,
      reasoningEffort,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      protocolParams: { transport: "pi-rpc" },
    };
  },
  async discoverModels(options) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs ?? options.config.catalogRefreshTimeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]);
    return connect(this.buildLaunchSpec(options), options.cwd ?? process.cwd(), signal, async (rpc, binaryPath) => {
      const { state, available } = await rpc.open();
      const models = available.map((m) => {
        const reasoningLevels = levels(m);
        const isDefault = key(m) === key(state.model);
        return ModelDescriptorSchema.parse({
          provider: "pi",
          id: key(m),
          label: m.name || m.id,
          isDefault,
          reasoningLevels,
          supportsReasoningEffort: !!reasoningLevels.length,
          defaultReasoningLevel:
            isDefault && reasoningLevels.includes(String(state.thinkingLevel)) ? state.thinkingLevel : undefined,
        });
      });
      return {
        binaryPath,
        models,
        attachmentSupport: available.some((m) => Array.isArray(m.input) && m.input.includes("image"))
          ? ("images" as const)
          : ("none" as const),
      };
    });
  },
};

export async function runPiTurn(spec: ProviderLaunchSpec, turn: Turn) {
  const startup = AbortSignal.any([turn.signal, AbortSignal.timeout(turn.timeoutMs)]);
  return connect(
    spec,
    turn.cwd,
    startup,
    async (rpc) => {
      const { state, available } = await rpc.open();
      if (
        typeof state.sessionId !== "string" ||
        !state.sessionId ||
        (turn.nativeId && state.sessionId !== turn.nativeId)
      )
        throw new Error("Pi could not restore the original session.");
      const model = available.find((m) => key(m) === (spec.model ?? key(state.model)));
      if (!model)
        throw new Error(
          "The selected Pi model is unavailable. Check its provider login with /login or choose another model.",
        );
      if (turn.images?.length && !(Array.isArray(model.input) && model.input.includes("image")))
        throw new Error("This Pi model cannot receive images.");
      if (key(state.model) !== key(model))
        await rpc.request("set_model", { provider: model.provider, modelId: model.id });
      if (spec.reasoningEffort) {
        if (!levels(model).includes(spec.reasoningEffort)) throw new Error("Unsupported Pi thinking level.");
        await rpc.request("set_thinking_level", { level: spec.reasoningEffort });
      }
      const actual = await rpc.request("get_state");
      if (key(actual.model) !== key(model) || (spec.reasoningEffort && actual.thinkingLevel !== spec.reasoningEffort))
        throw new Error("Pi did not accept the selected model or thinking level.");
      if (turn.compact) {
        if (!turn.nativeId) throw new Error("Pi needs an existing session to compact.");
        await rpc.request("compact", {}, turn.signal);
        turn.compact();
      } else {
        await stream(rpc, turn, state.sessionId);
      }
      // A missing usage reading must not make a completed turn look safe to retry.
      const stats = await rpc
        .request("get_session_stats", {}, AbortSignal.any([turn.signal, AbortSignal.timeout(turn.timeoutMs)]))
        .catch(() => {
          turn.signal.throwIfAborted();
          return undefined;
        });
      const contextUsage = stats?.contextUsage;
      if (
        isRecord(contextUsage) &&
        typeof contextUsage.tokens === "number" &&
        typeof contextUsage.contextWindow === "number"
      )
        turn.usage?.(contextUsage.tokens, contextUsage.contextWindow);
    },
    turn,
  );
}

async function stream(rpc: PiRpc, turn: Turn, id: string) {
  const result = await rpc.request("prompt", { message: turn.prompt, images: turn.images });
  if (result.disposition === "handled") return;
  if (result.disposition !== "started") throw new Error("Update Pi to support RPC turn tracking.");
  // Pi persists the session on the user message, even if the first reply is interrupted.
  turn.opened(id);
  let failed: Error | undefined;
  let text = "";
  for (;;) {
    const e = await rpc.next(turn.signal);
    const delta = e.assistantMessageEvent;
    if (
      e.type === "message_update" &&
      isRecord(delta) &&
      delta.type === "text_delta" &&
      typeof delta.delta === "string"
    ) {
      turn.append(delta.delta);
      text += delta.delta;
    }
    if (e.type === "message_end" && isRecord(e.message) && e.message.role === "assistant") {
      const m = e.message;
      failed = m.stopReason === "error" || m.stopReason === "aborted" ? failure(m.errorMessage) : undefined;
      if (Array.isArray(m.content)) {
        const full = m.content
          .filter(isRecord)
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (full.startsWith(text) && full.length > text.length) turn.append(full.slice(text.length));
      }
      text = "";
    }
    if ((e.type === "tool_execution_start" || e.type === "tool_execution_end") && typeof e.toolCallId === "string") {
      turn.tool({
        id: e.toolCallId,
        name: String(e.toolName),
        status: e.type === "tool_execution_start" ? "running" : e.isError ? "error" : "done",
      });
    }
    if (e.type === "agent_settled") {
      if (failed || e.aborted) throw failed ?? failure(null);
      return;
    }
  }
}
