/** The last model, effort and access mode chosen for each provider, kept on this device. */
import {
  PermissionModeSchema,
  accessModesFor,
  type ChatSessionProvider,
  type ModelDescriptor,
  type PermissionMode,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { chatOptions } from "./chat-options";
import { modelOptions } from "./providers";

const KEY = "gomsoon.chatPreferences";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

interface Preference {
  model?: string;
  effort?: string;
  mode?: PermissionMode;
}

type Preferences = Partial<Record<ChatSessionProvider, Preference>>;

function deviceStorage(): PreferenceStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function read(storage: PreferenceStorage | undefined): Preferences {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(KEY) ?? "{}");
    return stored && typeof stored === "object" ? (stored as Preferences) : {};
  } catch {
    return {};
  }
}

/** Keeps only what was changed, so changing the mode does not fix the model. */
export function rememberChoice(
  provider: ChatSessionProvider,
  change: UpdateChatSettingsRequest,
  storage = deviceStorage(),
): void {
  const all = read(storage);
  const next: Preference = { ...all[provider] };
  if (change.mode !== undefined) next.mode = change.mode;
  if (change.model !== undefined) next.model = change.model ?? undefined;
  if (change.reasoningEffort !== undefined) next.effort = change.reasoningEffort ?? undefined;
  try {
    storage?.setItem(KEY, JSON.stringify({ ...all, [provider]: next }));
  } catch {
    // Storage can be full or blocked; the next chat then starts from the CLI's defaults.
  }
}

/** The settings to create a chat with: what was remembered, as far as the CLI still offers it. */
export function newChatSettings(
  provider: ChatSessionProvider,
  catalog: ModelDescriptor[],
  storage = deviceStorage(),
): { mode: PermissionMode; model?: string; reasoningEffort?: string } {
  const stored = read(storage)[provider] ?? {};
  const mode = PermissionModeSchema.safeParse(stored.mode);
  const chosenMode = mode.success && accessModesFor(provider).includes(mode.data) ? mode.data : "auto";
  const model = modelOptions(provider, catalog).some((m) => m.id === stored.model)
    ? stored.model
    : undefined;
  const { efforts } = chatOptions(provider, catalog, { mode: chosenMode, model });
  const effort = efforts.find((level) => level === stored.effort);
  return {
    mode: chosenMode,
    ...(model ? { model } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}
