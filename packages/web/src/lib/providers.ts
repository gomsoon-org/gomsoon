import {
  CHAT_PROVIDER_IDS,
  type ChatSessionProvider,
  type ModelDescriptor,
  type ProviderCatalogSnapshot,
} from "@gomsoon/protocol";

/** The providers to offer for a new chat: all but those whose CLI is not installed. */
export function installedProviders(
  catalogs: readonly ProviderCatalogSnapshot[],
): readonly ChatSessionProvider[] {
  const installed = CHAT_PROVIDER_IDS.filter(
    (id) => catalogs.find((c) => c.provider === id)?.error?.code !== "binary_not_found",
  );
  return installed.length > 0 ? installed : CHAT_PROVIDER_IDS;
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
