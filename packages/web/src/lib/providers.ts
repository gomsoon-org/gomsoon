import {
  CHAT_PROVIDER_IDS,
  isBuiltinProvider,
  type ChatSessionProvider,
  type ModelDescriptor,
  type ProviderCatalogSnapshot,
} from "@gomsoon/protocol";

/** Keep the built-in order and discovery order for extensions. Preserve an offline chat's ID. */
export function catalogProviders(
  catalogs: readonly ProviderCatalogSnapshot[],
  current?: ChatSessionProvider,
): ChatSessionProvider[] {
  const ids = new Set(catalogs.map((catalog) => catalog.provider));
  if (!catalogs.length) CHAT_PROVIDER_IDS.forEach((id) => ids.add(id));
  if (current) ids.add(current);
  const builtins = CHAT_PROVIDER_IDS.filter((id) => ids.delete(id));
  return [...builtins, ...ids];
}

/** The providers to offer for a new chat: all but missing CLIs and disabled custom agents. */
export function installedProviders(
  catalogs: readonly ProviderCatalogSnapshot[],
  selected?: ChatSessionProvider,
): readonly ChatSessionProvider[] {
  const providers = catalogProviders(catalogs);
  const installed = providers.filter((id) => {
    const catalog = catalogs.find((c) => c.provider === id);
    if (catalog?.error?.code === "binary_not_found") return false;
    return (
      isBuiltinProvider(id) ||
      Boolean(catalog?.enabled && (catalog.available || catalog.error?.code === "auth_required"))
    );
  });
  const choices = installed.length > 0 ? installed : providers.filter(isBuiltinProvider);
  // Keep a selected extension while reconnecting. The host blocks a missing registration.
  if (selected && !isBuiltinProvider(selected) && !choices.includes(selected)) choices.push(selected);
  return choices;
}

const EFFORT_NAMES: Record<string, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

/** The CLI names the levels, so one this list does not know is shown with a capital letter. */
export function effortLabel(level: string): string {
  return EFFORT_NAMES[level] ?? level.charAt(0).toUpperCase() + level.slice(1);
}

/**
 * agy has one model ID per effort, so each is its own choice in the composer. A chat that was given a
 * model without an effort keeps that ID as a choice too.
 */
export function modelOptions(
  provider: ChatSessionProvider,
  models: ModelDescriptor[],
  current?: string,
): ModelDescriptor[] {
  if (provider !== "antigravity") return models;
  return models.flatMap((model) => {
    if (model.reasoningLevels.length === 0) return [model];
    const perEffort = model.reasoningLevels.map((level) => ({
      ...model,
      id: `${model.id}-${level}`,
      label: `${model.label} (${effortLabel(level)})`,
    }));
    return model.id === current ? [model, ...perEffort] : perEffort;
  });
}
