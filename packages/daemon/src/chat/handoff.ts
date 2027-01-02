import { isUnrestricted, supportedMode, type ChatSessionState, type ProviderCatalogSnapshot, type SendTurnRequest } from "@gomsoon/protocol";
import type { ChatRuntimeManager } from "./chat-runtime.js";

export const handoffCommand = /^[/$](handoff|review-takeover)(?:\s+([\s\S]*))?$/;
export class HandoffError extends Error {}

export const transferPrefix = /^(?:\[(?:handoff|review-takeover)\]\s*)+/i;

export function nextChatTitle(title: string) {
  const original = title.replace(transferPrefix, "").trim() || "New chat";
  const number = / - (\d{1,9})$/.exec(original);
  const base = number ? original.slice(0, number.index) : original;
  return Array.from(base).slice(0, 70).join("") + " - " + (Number(number?.[1] ?? 1) + 1);
}

function handoffMode(source: ChatSessionState, provider: ChatSessionState["provider"], supportsAutoMode?: boolean) {
  if (source.provider === provider) return source.mode;
  // Only Codex keeps a sandbox in "auto". Translate access before matching mode IDs.
  if (isUnrestricted(source.provider, source.mode)) return supportedMode(provider, "full");
  const mode = supportedMode(provider, source.mode === "auto" ? "review" : source.mode);
  return provider === "claude" && mode === "review" && supportsAutoMode === false ? "ask" : mode;
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[\s_-]+/g, " ");
}

export function destination(source: ChatSessionState, args: string, catalogs: ProviderCatalogSnapshot[]) {
  let rest = args.trim();
  let provider = source.provider;
  let model = source.model;
  let reasoningEffort = source.reasoningEffort;
  const matches = catalogs.filter(c => c.enabled && c.available).flatMap(c => c.models.flatMap(m => {
    const names = [m.id, m.label, ...(m.aliases ?? [])];
    const gpt = /^gpt-([\d.]+)-([a-z]+)$/.exec(m.id);
    if (gpt) names.push(gpt[2]!, gpt[2] + " " + gpt[1], "gpt " + gpt[2] + " " + gpt[1]);
    return names.flatMap(name => {
      const prefix = rest.split(/\s+/).slice(0, normalize(name).split(" ").length);
      while (prefix.length && normalize(prefix.join(" ")) !== normalize(name)) prefix.pop();
      return prefix.length ? [{ c, m, count: prefix.length }] : [];
    });
  })).sort((a,b) => b.count - a.count);
  const best = matches[0];
  if (best) {
    if (matches.some(x => x.count === best.count && (x.c !== best.c || x.m !== best.m)))
      throw new HandoffError("Ambiguous model. Use its full ID.");
    provider = best.c.provider;
    model = best.m.id;
    rest = rest.replace(new RegExp("^(?:\\S+\\s*){" + best.count + "}"), "");
    if (model !== source.model || provider !== source.provider) reasoningEffort = undefined;
  }
  if (/^(gpt|claude|gemini|astra|luna|sol|opus|sonnet|haiku)\b|^\d+\.\d+/i.test(rest))
    throw new HandoffError("Unknown model. Check the provider catalog.");
  const catalog = catalogs.find(c => c.provider === provider);
  if (!catalog?.enabled || !catalog.available) throw new HandoffError("Destination provider unavailable.");
  const selected = catalog.models.find(m => m.id === model);
  const token = rest.split(/\s+/, 1)[0]!;
  const level = selected?.reasoningLevels.find(value => value === token)
    ?? selected?.reasoningLevels.find(value => value.toLowerCase() === token.toLowerCase());
  if (level && token !== "--") {
    reasoningEffort = level;
    rest = rest.slice(token.length).trimStart();
  } else if (/^(low|medium|high|xhigh|max|ultra|persistent)$/i.test(token)) {
    throw new HandoffError("Unsupported effort for this model.");
  }
  return { provider, model, reasoningEffort, supportsAutoMode: selected?.supportsAutoMode, instructions: rest.replace(/^--(?:\s+|$)/, "") };
}

type Port = Pick<ChatRuntimeManager, "peekSession" | "isReadOnlyAdvance" | "isBusy" | "sendTurn" | "createSession" |
  "handoffContext" | "listSessionSummaries" | "addPluginNote">;

export function handoffs(chat: Port, catalog: () => Promise<ProviderCatalogSnapshot[]>,
  blocked: (id: string) => string | boolean | null | undefined, archive: (id: string, revision: number) => Promise<void>) {
  function blockReason(id: string) {
    const reason = blocked(id);
    if (typeof reason === "string" && reason) return reason;
    return reason ? "Handoff is not available for this chat right now." : null;
  }

  function check(id: string, revision?: number) {
    const s = chat.peekSession(id);
    if (!s) throw new HandoffError("Chat not found.");
    if (s.archivedAt) throw new HandoffError("Cannot hand off an archived chat.");
    if (!s.projectId || !s.cwd) throw new HandoffError("Handoff requires a project chat with a working directory.");
    const reason = blockReason(id);
    if (reason) throw new HandoffError(reason);
    if (s.pendingPermissions.length) throw new HandoffError("Resolve pending permissions before handing off.");
    if (s.status !== "idle" || s.activeTurnId || chat.isBusy(id))
      throw new HandoffError("Wait for the current turn to finish before handing off.");
    if (s.queue?.length || s.pendingSteers?.length)
      throw new HandoffError("Clear queued messages before handing off.");
    if (s.quotaWait) throw new HandoffError("Wait for the quota pause to end before handing off.");
    if (s.restartRecovery || s.deliveryUnknown || s.pendingDirectoryChange || s.pendingProviderHandoff)
      throw new HandoffError("Finish pending recovery or chat changes before handing off.");
    if (chat.listSessionSummaries().some(c => c.parentSessionId === id && chat.isBusy(c.sessionId)))
      throw new HandoffError("Wait for child chats to finish before handing off.");
    if (revision !== undefined && s.revision !== revision && !chat.isReadOnlyAdvance(id, revision))
      throw new HandoffError("The chat changed during handoff.");
    return s;
  }

  async function warn(id: string) {
    await chat.addPluginNote(id, { id: "gomsoon-handoff", name: "Gomsoon" },
      { text: "Handoff incomplete. Check both chats before continuing. No further automatic steps will run." })
      .catch(() => console.warn("Could not record interrupted handoff"));
  }

  return async (caller: string, request: SendTurnRequest) => {
    const [, kind, raw = ""] = handoffCommand.exec(request.prompt)!;
    const named = /^(['"])(.+?)\1(?:\s+|$)/.exec(raw);
    let id = caller;
    if (named) {
      const candidates = chat.listSessionSummaries().filter(s => s.title === named[2]);
      if (candidates.length !== 1) throw new HandoffError("Choose one unique source chat title.");
      id = candidates[0]!.sessionId;
    } else if (/^['"]/.test(raw)) throw new HandoffError("Close the source title quote.");
    if (request.attachmentIds?.length || request.firstFolder)
      throw new HandoffError("Send the handoff command alone without attachments.");
    const callerReason = blockReason(caller);
    if (callerReason) throw new HandoffError(callerReason);
    const initial = check(id);
    if (!initial.messages.some(m => m.role === "user"))
      throw new HandoffError("Choose a chat with an existing conversation.");
    const { instructions, supportsAutoMode, ...target } = destination(initial, raw.slice(named?.[0].length ?? 0), await catalog());
    check(id, initial.revision);
    const review = kind === "review-takeover";
    const prompt = [
      "Gomsoon is transferring this task to an independent chat. Only write a handoff brief.",
      "Do not launch agents, run transfer commands, archive, or continue work. Omit credentials and secrets.",
      "Include the user goal, constraints, actual worktree paths, decisions, evidence, pending questions and next steps.",
      review ? "Include the full review scope, original requirements, artifacts and unresolved risks for independent verification." : "Keep it concise.",
      "Start your reply with GOMSOON_BRIEF on its own line. If blocked, explain without this marker.",
      instructions && "Additional instructions for the receiver: " + instructions,
    ].filter(Boolean).join("\n");
    return chat.sendTurn(id, { prompt, clientRequestId: request.clientRequestId,
      seen: named ? undefined : request.seen }, { noWiderAccess: true,
      onSavedReply: async (text, revision) => {
        try {
          const source = check(id, revision);
          const brief = /^GOMSOON_BRIEF\s*\n([\s\S]+)/.exec(text.trim())?.[1]?.trim();
          if (!brief || source.cwd !== initial.cwd || source.workspaceId !== initial.workspaceId) return warn(id);
          const title = nextChatTitle(source.title);
          const mode = handoffMode(source, target.provider, supportsAutoMode);
          const next = await chat.createSession({
            workspaceId: source.workspaceId,
            mode,
            sandboxMode: source.sandboxMode,
            title,
            ...target,
          });
          check(id, revision);
          if (next.cwd !== source.cwd || next.parentSessionId || next.provider !== target.provider) return warn(id);
          const receiver = next.sessionId;
          const goal = review ? "Independently review the original conversation, requirements and work before continuing. Report findings and address outstanding tasks." :
            "Continue the task from the brief.";
          const context = [
            "Gomsoon handoff. Verify that you can continue independently in the stated worktree. Do not start work yet.",
            "If ready, reply exactly GOMSOON_READY. Otherwise explain what is missing. Never create another agent for this transfer.",
            "Source chat: " + id, "Working directory: " + source.cwd, goal, instructions, brief,
          ].join("\n\n");
          await chat.sendTurn(receiver, { prompt: chat.handoffContext(source, context, review) }, { noWiderAccess: true,
            onSavedReply: async (reply, readyRevision) => {
              try {
                check(id, revision);
                const ready = check(receiver, readyRevision);
                if (reply.trim() !== "GOMSOON_READY" || ready.cwd !== source.cwd || ready.workspaceId !== source.workspaceId)
                  return warn(id);
                const task = chat.handoffContext(source, [goal, instructions].filter(Boolean).join("\n"), false);
                await chat.sendTurn(receiver, { prompt: task }, { noWiderAccess: true });
                const unchanged = check(id, revision);
                await archive(id, unchanged.revision);
              } catch { await warn(id); }
            } });
        } catch { await warn(id); }
      } });
  };
}

// A title or an archived parent alone is not evidence of a transfer.
export function legacyHandoff(messages: ChatSessionState["messages"], child: Pick<ChatSessionState, "sessionId" | "messages">) {
  const last = messages.findLastIndex(m => m.role === "user" && !m.text.startsWith("[Gomsoon]"));
  if (last < 0 || !handoffCommand.test(messages[last]!.text.trim()) ||
      !child.messages.some(m => m.role === "assistant" && m.text.trim() && !m.hostError && !m.interrupted)) return false;
  const launches = messages.slice(last + 1).flatMap(m => m.role === "assistant" ? m.toolCalls : [])
    .filter(t => t.name === "MCP Tool create_agent" && t.status === "done");
  if (launches.length !== 1) return false;
  try {
    return JSON.parse(launches[0]!.output ?? "").agentId === child.sessionId;
  } catch {
    return false;
  }
}
