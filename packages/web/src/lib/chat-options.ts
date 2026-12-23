/** What a chat can choose, from the provider's CLI model list. Used by every place that offers it. */
import {
  accessModesFor,
  supportedMode,
  type ChatSessionProvider,
  type ModelDescriptor,
  type PermissionMode,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { modelOptions } from "./providers";

export interface ChatChoice {
  model?: string;
  effort?: string;
  mode: PermissionMode;
  /** Set for a chat whose model the app does not know, such as an imported one. */
  keepsOwnModel?: boolean;
}

export interface ChatOptions extends ChatChoice {
  models: ModelDescriptor[];
  /** Empty where the effort is not a setting of its own. */
  efforts: string[];
  modes: PermissionMode[];
}

/** Antigravity names the effort in the model ID, and the Gemini CLI has no effort setting. */
const hasEffortSetting = (provider: ChatSessionProvider) =>
  provider === "claude" || provider === "codex";

/** The lists to offer and the choice they allow that is closest to the one asked for. */
export function chatOptions(
  provider: ChatSessionProvider,
  catalog: ModelDescriptor[],
  choice: ChatChoice,
): ChatOptions {
  const listed = modelOptions(provider, catalog, choice.model);
  const models =
    choice.model && !listed.some((m) => m.id === choice.model)
      ? [
          ...listed,
          {
            id: choice.model,
            label: choice.model,
            provider,
            isDefault: false,
            supportsReasoningEffort: false,
            reasoningLevels: [],
          },
        ]
      : listed;
  const usual = models.find((m) => m.isDefault);
  // A chat with no model of its own runs the CLI's default, which the user's settings or account can
  // set to another model than the one listed as default. So no model is named until one is saved.
  const effortSetting = hasEffortSetting(provider);
  const selected = choice.model ? models.find((m) => m.id === choice.model) : undefined;
  // The listed default's levels are still offered before a model is picked.
  const leveled = selected ?? (effortSetting && !choice.keepsOwnModel ? usual : undefined);
  const levels = leveled?.reasoningLevels ?? [];
  // With no list to check it against, a saved effort is still sent, so it is still shown.
  const unlisted = !leveled || !listed.some((m) => m.id === leveled.id);
  const known = levels.length === 0 && unlisted && choice.effort ? [choice.effort] : levels;
  const efforts = effortSetting ? known : [];
  // With no saved effort none is named: the CLI's own may differ from the one its list marks. A saved
  // one the model lacks gives way to the listed default, which is then what gets sent.
  const effort = choice.effort
    ? [choice.effort, selected?.defaultReasoningLevel].find(
        (level) => level !== undefined && efforts.includes(level),
      )
    : undefined;
  return {
    models,
    model: selected?.id,
    efforts,
    effort,
    modes: accessModesFor(provider),
    mode: supportedMode(provider, choice.mode),
  };
}

/** The listed default effort of the model the options name, where effort is a setting. */
function usualEffort({ models, model, efforts }: ChatOptions): string | undefined {
  const level = models.find((m) => m.id === model)?.defaultReasoningLevel;
  return efforts.find((offered) => offered === level);
}

/** The effort to send with a turn: what was chosen, unless the list shows the model lacks it. */
export function turnEffort(
  provider: ChatSessionProvider,
  catalog: ModelDescriptor[],
  choice: ChatChoice,
): string | null {
  if (!choice.effort) return null;
  const { efforts, effort } = chatOptions(provider, catalog, choice);
  if (efforts.length > 0) return effort ?? null;
  // A model the list shows without effort levels takes none; an unlisted one keeps what was saved.
  const listed = catalog.some((m) => m.id === choice.model);
  return listed && hasEffortSetting(provider) ? null : choice.effort;
}

/** What to change when another model is picked. */
export function changeModel(
  provider: ChatSessionProvider,
  catalog: ModelDescriptor[],
  choice: ChatChoice,
  model: string,
): UpdateChatSettingsRequest {
  const options = chatOptions(provider, catalog, { ...choice, model });
  return { model, reasoningEffort: options.effort ?? usualEffort(options) ?? null };
}

const AUTO_MODES: Record<ChatSessionProvider, { label: string; detail: string }> = {
  claude: { label: "Auto (Bypass)", detail: "Runs tools and changes files without asking" },
  codex: { label: "Auto (Workspace)", detail: "Changes files in this folder without asking. No network" },
  antigravity: { label: "Auto (Full access)", detail: "Approves edits and commands without asking" },
  gemini: { label: "Auto", detail: "Runs tools without asking" },
};

export function modeText(
  provider: ChatSessionProvider,
  mode: PermissionMode,
): { label: string; detail: string } {
  if (mode === "auto") return AUTO_MODES[provider];
  if (mode === "full") {
    return { label: "Full access", detail: "Uses the network and changes files anywhere, without asking" };
  }
  return mode === "ask"
    ? { label: "Ask", detail: "Asks before it runs a tool or changes a file" }
    : { label: "Plan", detail: "Reads and plans, changes nothing" };
}
