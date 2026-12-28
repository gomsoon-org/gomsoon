/** The last model, effort and permission chosen for each provider, kept on this device. */
import {
  ChatSessionProviderSchema,
  PermissionModeSchema,
  type ChatSessionProvider,
  type PermissionMode,
  type ProviderCatalogSnapshot,
  type UpdateChatSettingsRequest,
} from "@gomsoon/protocol";
import { modeChoices, pickedModel, startMode, switchMode, turnModel } from "./chat-options";

const KEY = "gomsoon.chatPreferences";
const PROVIDER_KEY = "gomsoon.chatProvider";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

interface Preference {
  model?: string;
  effort?: string;
  /** Older versions kept a `mode`, chosen when the modes had other names. It is not read. */
  permission?: PermissionMode;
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

function preference(provider: ChatSessionProvider, storage: PreferenceStorage | undefined): Preference {
  const stored = read(storage)[provider] ?? {};
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return {
    model: text(stored.model),
    effort: text(stored.effort),
    permission: PermissionModeSchema.safeParse(stored.permission).data,
  };
}

/** Keeps only what was changed, so changing the permission does not fix the model. */
export function rememberChoice(
  provider: ChatSessionProvider,
  change: UpdateChatSettingsRequest,
  storage = deviceStorage(),
): void {
  const all = read(storage);
  const next: Preference = { ...all[provider] };
  if (change.mode !== undefined) next.permission = change.mode;
  if (change.model !== undefined) next.model = change.model ?? undefined;
  if (change.reasoningEffort !== undefined) next.effort = change.reasoningEffort ?? undefined;
  try {
    storage?.setItem(KEY, JSON.stringify({ ...all, [provider]: next }));
  } catch {
    // Storage can be full or blocked; the next chat then starts from the CLI's defaults.
  }
}

/** The provider a new chat starts with. */
export function rememberProvider(provider: ChatSessionProvider, storage = deviceStorage()): void {
  try {
    storage?.setItem(PROVIDER_KEY, provider);
  } catch {
    // The next chat then starts with the first provider.
  }
}

export function rememberedProvider(storage = deviceStorage()): ChatSessionProvider {
  try {
    const stored = storage?.getItem(PROVIDER_KEY);
    return ChatSessionProviderSchema.safeParse(stored).data ?? "claude";
  } catch {
    return "claude";
  }
}

/** The settings to create a chat with: what was remembered, as far as the CLI still offers it. */
export function newChatSettings(
  provider: ChatSessionProvider,
  snapshot: ProviderCatalogSnapshot | undefined,
  storage = deviceStorage(),
): { mode?: PermissionMode; model?: string; reasoningEffort?: string } {
  // Before the CLI has reported anything, the daemon decides.
  if (!snapshot) return {};
  const stored = preference(provider, storage);
  const { model, reasoningEffort } =
    snapshot.models.length > 0
      ? turnModel(provider, snapshot.models, stored)
      : { model: null, reasoningEffort: null };
  const used = pickedModel(provider, snapshot.models, stored).model;
  return {
    mode: startMode(provider, modeChoices(provider, snapshot, undefined, used), stored.permission),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/** The effort last used with a provider, which its next model gets if it has it. */
export function rememberedEffort(
  provider: ChatSessionProvider,
  snapshot: ProviderCatalogSnapshot | undefined,
  storage = deviceStorage(),
): string | undefined {
  return pickedModel(provider, snapshot?.models ?? [], preference(provider, storage)).effort;
}

/** The mode a chat gets when it moves to `provider`. */
export function modeAfterSwitch(
  provider: ChatSessionProvider,
  modes: readonly PermissionMode[],
  current: PermissionMode,
  storage = deviceStorage(),
): PermissionMode {
  return switchMode(provider, modes, current, preference(provider, storage).permission);
}
