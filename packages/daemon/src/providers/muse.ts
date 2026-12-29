import { MuseClient, SchemaCompatibilityError } from "@muse-code/sdk";
import { ModelDescriptorSchema, type ChatToolCall } from "@gomsoon/protocol";
import { createProviderEnv, resolveExecutablePath, resolveProviderCommand, isRecord } from "./launch-config.js";
import { ProviderAdapterError } from "./errors.js";
import type { ProviderAdapter, ProviderLaunchSpec } from "./types.js";

const setupHint = "Install Muse Code on the host, sign in there and check that muse serve is available on PATH.";
const clientInfo = { name: "gomsoon", version: "0.1.0" };

async function openHost(spec: ProviderLaunchSpec, signal: AbortSignal, shutdownTimeoutMs: number, cwd?: string) {
  const binary = await resolveExecutablePath(spec.command, spec.env);
  if (!binary) throw new ProviderAdapterError({ provider: "muse", code: "binary_not_found", message: setupHint });
  let client: MuseClient;
  try {
    client = await MuseClient.spawn({ museBin: binary, args: spec.args, env: spec.env, cwd, clientInfo, signal, shutdownTimeoutMs, refuseDeclaredBreakingSchema: true });
  } catch (cause) {
    if (cause instanceof SchemaCompatibilityError) throw new Error("Update Muse Code to a compatible MSP version.");
    const reason = signal.aborted ? "The startup was interrupted or timed out." : setupHint;
    throw new Error("Muse Code failed to start. " + reason, { cause });
  }
  if (client.durability.kind === "ephemeral") {
    await client.close();
    throw new Error("Enable durable sessions on the Muse Code host to resume chats.");
  }
  return { client, binary };
}

type MuseModel = Awaited<ReturnType<MuseClient["listModels"]>>["models"][number];

function tiers(model: MuseModel) {
  return model.reasoningEffortVariants?.length ? model.reasoningEffortVariants.map(v => v.tier)
    : Array.isArray(model.variants) ? model.variants : [];
}

export const museAdapter: ProviderAdapter = {
  id: "muse",
  buildLaunchSpec({ config, baseEnv, model, reasoningEffort }) {
    const { binary, prefixArgs } = resolveProviderCommand("muse", config);
    return {
      provider: "muse", command: binary, args: [...prefixArgs, "serve"],
      env: createProviderEnv("muse", config, { baseEnv }), model, reasoningEffort,
      supportsAppendSystemPrompt: false, systemPromptDelivery: "prepend_first_prompt",
      protocolParams: { transport: "msp" },
    };
  },
  async discoverModels(options) {
    const timeoutMs = options.timeoutMs ?? options.config.catalogRefreshTimeoutMs;
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs),
      ...(options.signal ? [options.signal] : [])]);
    const { client, binary } = await openHost(this.buildLaunchSpec(options), signal, timeoutMs, options.cwd);
    const close = () => { void client.close().catch(() => {}); };
    signal.addEventListener("abort", close, { once: true });
    try {
      signal.throwIfAborted();
      const catalog = await client.listModels();
      const models = catalog.models.map(model => {
        const variants = model.reasoningEffortVariants ?? [];
        const levels = tiers(model);
        return ModelDescriptorSchema.parse({
          provider: "muse", id: model.modelId, label: model.displayLabel || model.modelId, isDefault: model.isDefault,
          reasoningLevels: levels, supportsReasoningEffort: levels.length > 0,
          reasoningLabels: Object.fromEntries(variants.map(v => [v.tier, v.description || v.tier])),
          defaultReasoningLevel: model.defaultReasoningEffort,
        });
      });
      return { binaryPath: binary, models };
    } catch {
      throw new Error("Could not list Muse Code models. " + setupHint);
    } finally {
      signal.removeEventListener("abort", close);
      await client.close();
    }
  },
};

export function withMuse(entries: readonly { source: string; adapter: ProviderAdapter }[] = []) {
  return entries.some(entry => entry.adapter.id === "muse") ? entries : [...entries, { source: "gomsoon:muse", adapter: museAdapter }];
}

export async function runMuseTurn(spec: ProviderLaunchSpec, options: {
  cwd: string;
  nativeId?: string;
  signal: AbortSignal;
  timeoutMs: number;
  interruptGraceMs: number;
  prompt: string;
  compact?: () => void;
  usage?: (used: number, window: number) => void;
  opened: (id: string) => void;
  append: (text: string) => void;
  tool: (call: Pick<ChatToolCall, "id" | "name" | "status">) => void;
  approve: (tool: string, args: string, requirement: unknown) => Promise<boolean>;
}) {
  const { signal, nativeId, timeoutMs } = options;
  const startup = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const { client } = await openHost(spec, startup, timeoutMs, options.cwd);
  const close = () => { void client.close().catch(() => {}); };
  let deadline: NodeJS.Timeout | undefined;
  // Let the SDK cancel a running turn first. Bound a stuck turn/start or cancel reply.
  const scheduleForcedClose = () => { deadline = setTimeout(close, options.interruptGraceMs); };
  startup.addEventListener("abort", close, { once: true });
  try {
    startup.throwIfAborted();
    if (options.compact && !nativeId) throw new Error("Muse Code needs the original session to compact.");
    const model = spec.model ? { modelId: spec.model } : {};
    const session = nativeId
      ? await client.resumeSession({ sessionId: nativeId, ...model })
      : await client.startSession({ workspaceRoot: options.cwd, approvalMode: "promptUnmatched", ...model });
    if (nativeId) {
      if (session.sessionId !== nativeId) throw new Error("Muse Code resumed a different session.");
      const opening = session.opening;
      if (opening?.verb === "session/resume" &&
        (opening.result.session.activeTurnId || opening.result.pendingRequests.length)) {
        throw new Error("The previous Muse Code turn is still active. Finish it on the host before continuing.");
      }
      const { effectiveMode } = await session.setApprovalMode("promptUnmatched");
      if (effectiveMode.mode !== "promptUnmatched") throw new Error("Muse Code could not restore Ask mode.");
    }
    startup.throwIfAborted();
    startup.removeEventListener("abort", close);
    signal.addEventListener("abort", scheduleForcedClose, { once: true });
    options.opened(session.sessionId);
    session.onApproval(async request => {
      const once = request.availableChoices.filter(choice => choice.scope === "once");
      const allow = once.find(choice => choice.decision === "approved");
      const deny = once.find(choice => choice.decision === "denied") ?? once.find(choice => choice.decision === "abort");
      const accepted = allow && !signal.aborted && await options.approve(request.toolName, request.rawArgs, request.currentRequirementId);
      const choice = accepted && !signal.aborted ? allow : deny;
      if (!choice) throw new Error("Muse Code offered no safe approval choice.");
      return { choiceId: choice.choiceId };
    });
    session.onApprovalError(close);
    const messages = new Map<string, string>();
    let lastMessage: string | undefined;
    function append(id: string, text: string) {
      if (!text) return;
      options.append(lastMessage && lastMessage !== id ? "\n\n" + text : text);
      lastMessage = id;
    }
    let compactId: string | undefined;
    const early = new Map<string, string>();
    let finish!: (outcome: string) => void;
    const completion = new Promise<string>(resolve => { finish = resolve; });
    client.onNotification(({ method, params }) => {
      if (!isRecord(params) || params.sessionId !== session.sessionId || signal.aborted) return;
      if (method === "session/contextUsage" && typeof params.usedTokens === "number" && typeof params.windowTokens === "number")
        options.usage?.(params.usedTokens, params.windowTokens);
      const item = params.item;
      if (options.compact && method === "item/completed" && isRecord(item) && item.kind === "compaction" &&
          typeof item.outcome === "string" && item.trigger !== "auto") {
        if (typeof item.commandId !== "string" || item.commandId === compactId) finish(item.outcome);
        else if (!compactId) early.set(item.commandId, item.outcome);
      }
      if (isRecord(item) && item.kind === "toolCall" && typeof item.itemId === "string") {
        options.tool({
          id: item.itemId, name: typeof item.tool === "string" ? item.tool : "Tool",
          status: item.status === "completed" ? "done" : item.status === "inProgress" ? "running" : "error",
        });
      } else if (isRecord(item) && item.kind === "agentMessage" && typeof item.itemId === "string") {
        const previous = messages.get(item.itemId) ?? "";
        const text = typeof item.text === "string" ? item.text : previous;
        if (text.startsWith(previous) && text !== previous) append(item.itemId, text.slice(previous.length));
        messages.set(item.itemId, text);
      } else if (method === "item/delta" && typeof params.itemId === "string" && messages.has(params.itemId)
        && (!params.field || params.field === "text") && typeof params.delta === "string") {
        messages.set(params.itemId, messages.get(params.itemId) + params.delta);
        append(params.itemId, params.delta);
      }
    });
    if (options.compact) {
      const result = await session.compact();
      if (result.status === "noop") return;
      if (result.status !== "accepted") throw new Error("Muse Code declined compaction.");
      compactId = result.commandId;
      const outcome = early.get(compactId) ?? await Promise.race([completion, client.closed]);
      if (outcome === "compacted") options.compact();
      else if (outcome !== "noop") throw new Error("Muse Code did not finish compaction.");
      return;
    }
    let reasoningEffort;
    if (spec.reasoningEffort) {
      const catalog = await client.listModels({ sessionId: session.sessionId });
      const selected = catalog.models.find(m => spec.model ? m.modelId === spec.model : m.isActive)
        ?? (!spec.model && !nativeId ? catalog.models.find(m => m.isDefault) : undefined);
      reasoningEffort = selected && tiers(selected).find(tier => tier === spec.reasoningEffort);
      if (!reasoningEffort) throw new Error("Muse Code does not offer this effort for the selected model.");
    }
    const { outcome, finalText } = await Promise.race([
      session.run(options.prompt, { signal, reasoningEffort }),
      client.closed.then(() => { throw new Error("Muse Code closed before the turn finished. Check the host and permission choices."); }),
    ]);
    if (outcome.kind !== "completed" || outcome.params.terminal !== "completed") {
      const failure = outcome.kind === "completed" ? outcome.params.error : undefined;
      if (failure?.kind === "authRequired") throw new Error("Sign in to Muse Code on the host and try again.");
      throw new Error(failure ? `Muse Code: ${failure.message}` : "Muse Code did not complete the turn.");
    }
    if (!lastMessage && finalText) options.append(finalText);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", scheduleForcedClose);
    startup.removeEventListener("abort", close);
    await client.close();
  }
}
