/** What a chat can choose, from what the provider's CLI reports. Used by every place that offers it. */
import {
  ACCESS_RANK,
  accessModesFor,
  defaultMode,
  isBuiltinProvider,
  isUnrestricted,
  modeText,
  offeredModes,
  type ChatSessionProvider,
  type ModelDescriptor,
  type PermissionMode,
  type ProviderCatalogSnapshot,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";

export interface ChatChoice {
  speed?: string;
  model?: string;
  effort?: string;
  mode: PermissionMode;
  /** Set for a chat whose model the app does not know, such as an imported one. */
  keepsOwnModel?: boolean;
}

interface ModelPick {
  /** The entry of the CLI's list that the chat runs. Missing when the app cannot tell. */
  model?: ModelDescriptor;
  label: string;
  /** Empty for a model without effort levels. */
  efforts: string[];
  /** Missing when the CLI does not say which one it uses. */
  effort?: string;
}

function levelsOf(model: ModelDescriptor | undefined): string[] {
  return model?.reasoningLevels ?? [];
}

/** agy names the effort in the model ID, so its IDs are taken apart to be shown. */
function findModel(
  provider: ChatSessionProvider,
  models: readonly ModelDescriptor[],
  id: string,
): { model: ModelDescriptor; effort?: string } | undefined {
  const model = models.find((m) => m.id === id) ?? models.find((m) => m.aliases?.includes(id));
  if (model) return { model };
  if (provider !== "antigravity") return undefined;
  for (const candidate of models) {
    const effort = candidate.reasoningLevels.find((level) => `${candidate.id}-${level}` === id);
    if (effort) return { model: candidate, effort };
  }
  return undefined;
}

/** The model a chat starts with when nothing was chosen. */
function usualModel(models: readonly ModelDescriptor[]): ModelDescriptor | undefined {
  return models.find((m) => m.isDefault) ?? models[0];
}

/**
 * What the chat runs. A chosen model that the CLI no longer lists gives way to the CLI's default, and
 * an effort the model lacks to that model's own, so that what is shown can be sent.
 */
export function pickedModel(
  provider: ChatSessionProvider,
  models: readonly ModelDescriptor[],
  choice: Omit<ChatChoice, "mode">,
): ModelPick {
  if (models.length === 0) {
    // Nothing to check the choice against, so it is kept as it is.
    return {
      label: choice.model ?? "Default model",
      efforts: choice.effort ? [choice.effort] : [],
      effort: choice.effort,
    };
  }
  if (!choice.model && choice.keepsOwnModel) return { label: "Current model", efforts: [] };
  const found = choice.model ? findModel(provider, models, choice.model) : undefined;
  const model = found?.model ?? usualModel(models)!;
  const efforts = levelsOf(model);
  const gone = choice.model !== undefined && !found;
  const wanted = gone ? undefined : (found?.effort ?? choice.effort);
  return {
    model,
    label: model.label,
    efforts,
    effort: model.effortDiscoveryFailed ? wanted
      : [wanted, model.defaultReasoningLevel].find((level) => level && efforts.includes(level)),
  };
}

/** The model and effort as a request names them. */
export function pickRequest(
  provider: ChatSessionProvider,
  model: ModelDescriptor,
  effort: string | undefined,
): { model: string; reasoningEffort: string | null } {
  return provider === "antigravity"
    ? { model: effort ? `${model.id}-${effort}` : model.id, reasoningEffort: null }
    : { model: model.id, reasoningEffort: effort ?? null };
}

/** The model and effort to send with a message: the ones on show, or the saved ones without a list. */
export function turnModel(
  provider: ChatSessionProvider,
  models: readonly ModelDescriptor[],
  choice: Omit<ChatChoice, "mode">,
): { model: string | null; reasoningEffort: string | null } {
  const { model, effort } = pickedModel(provider, models, choice);
  if (model) return pickRequest(provider, model, effort);
  return { model: choice.model ?? null, reasoningEffort: choice.effort ?? null };
}

/** What to change when a model is picked: the effort stays if the model has it. */
export function changeModel(
  provider: ChatSessionProvider,
  model: ModelDescriptor,
  effort?: string,
  currentModelId?: string,
): UpdateChatSettingsRequest {
  if (model.effortDiscoveryFailed && model.id === currentModelId) return pickRequest(provider, model, effort);
  const levels = levelsOf(model);
  const next = [effort, model.defaultReasoningLevel].find((level) => level && levels.includes(level));
  return pickRequest(provider, model, next);
}

/** The modes to offer, and the one in use even if only older chats still have it. */
export function modeChoices(
  provider: ChatSessionProvider,
  snapshot: ProviderCatalogSnapshot | undefined,
  current?: PermissionMode,
  model?: ModelDescriptor,
): PermissionMode[] {
  const known = snapshot?.accessModes;
  // A daemon from before the modes had the CLI's names has only these.
  const offered: PermissionMode[] = known
    ? offeredModes(provider).filter((mode) => known.includes(mode))
    : snapshot && isBuiltinProvider(provider)
      ? provider === "codex"
        ? ["plan", "ask", "auto", "full"]
        : ["plan", "ask", "auto"]
      : offeredModes(provider);
  const usable = offered.filter((mode) => runsIn(provider, mode, model));
  const keeps =
    current && !usable.includes(current) && accessModesFor(provider).includes(current) &&
    runsIn(provider, current, model);
  return keeps ? [...usable, current].sort((a, b) => ACCESS_RANK[a] - ACCESS_RANK[b]) : usable;
}

/** Claude Code refuses its auto mode for a model that does not support it. */
function runsIn(
  provider: ChatSessionProvider,
  mode: PermissionMode,
  model: ModelDescriptor | undefined,
): boolean {
  return !(provider === "claude" && mode === "review" && model?.supportsAutoMode === false);
}

/** The offered mode that lets an agent do as much as `limit`, or the closest one that allows less. */
function widestWithin(modes: readonly PermissionMode[], limit: PermissionMode): PermissionMode | undefined {
  return modes
    .filter((mode) => mode !== "plan" && ACCESS_RANK[mode] <= ACCESS_RANK[limit])
    .sort((a, b) => ACCESS_RANK[b] - ACCESS_RANK[a])[0];
}

/** The mode the chat runs in: the chosen one, or the closest offered one that allows no more. */
export function usedMode(modes: readonly PermissionMode[], chosen: PermissionMode): PermissionMode {
  if (modes.includes(chosen)) return chosen;
  // Where the CLI's reviewer cannot decide, the person does.
  if (chosen === "review" && modes.includes("ask")) return "ask";
  return widestWithin(modes, chosen) ?? "plan";
}

/** The mode a new chat starts in. */
export function startMode(
  provider: ChatSessionProvider,
  modes: readonly PermissionMode[],
  remembered?: PermissionMode,
): PermissionMode {
  return remembered && modes.includes(remembered) ? remembered : usedMode(modes, defaultMode(provider));
}

/**
 * The mode a chat gets with another provider: the one last used there, held to what the chat allows
 * now. A chat that only plans keeps planning. Codex has nothing between planning and working in the
 * project, so its default is the least a chat that asked before can get.
 */
export function switchMode(
  provider: ChatSessionProvider,
  modes: readonly PermissionMode[],
  current: PermissionMode,
  remembered?: PermissionMode,
): PermissionMode {
  if (current === "plan") return "plan";
  const start = startMode(provider, modes, remembered);
  if (ACCESS_RANK[start] <= ACCESS_RANK[current]) return start;
  return widestWithin(modes, current) ?? usedMode(modes, defaultMode(provider));
}

export { isUnrestricted, modeText };
