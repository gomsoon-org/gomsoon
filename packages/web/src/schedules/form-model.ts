/** What the schedule form holds, and the request it sends. */
import {
  ACCESS_RANK,
  defaultScheduleMode,
  type ChatSessionProvider,
  type CreateScheduleRequest,
  type ProviderCatalogSnapshot,
  type Schedule,
  type UpdateScheduleRequest,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { providerName } from "../lib/provider-labels";
import { modeChoices, switchMode, usedMode } from "../lib/chat-options";
import { catalogProviders, modelOptions } from "../lib/providers";

export interface ScheduleFormState {
  name: string;
  prompt: string;
  cron: string;
  timeZone: string;
  cwd: string;
  provider: ChatSessionProvider;
  /** Empty means the provider's default. */
  model: string;
  reasoningEffort: string;
  mode: Schedule["mode"];
  endDate: string;
  maxRuns: string;
  archiveOnFinish: boolean;
}

export interface Choice {
  value: string;
  label: string;
}

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function timeZoneChoices(current: string): string[] {
  const known = Intl.supportedValuesOf?.("timeZone") ?? [];
  return [...new Set([...known, "UTC", current])].sort();
}

export function initialForm(
  schedule: Schedule | null,
  workspaces: readonly WorkspaceRecord[],
  catalogs: readonly ProviderCatalogSnapshot[],
  timeZone = localTimeZone(),
): ScheduleFormState {
  if (schedule) {
    return {
      name: schedule.name ?? "",
      prompt: schedule.prompt,
      cron: schedule.cron,
      timeZone: schedule.timeZone,
      cwd: schedule.cwd,
      provider: schedule.provider,
      model: schedule.model ?? "",
      reasoningEffort: schedule.reasoningEffort ?? "",
      mode: schedule.mode,
      endDate: schedule.endDate ?? "",
      maxRuns: schedule.maxRuns === null ? "" : String(schedule.maxRuns),
      archiveOnFinish: schedule.archiveOnFinish,
    };
  }
  const usable = catalogProviders(catalogs).find((id) =>
    catalogs.some((c) => c.provider === id && c.enabled && c.available),
  );
  const provider = usable ?? "claude";
  return {
    name: "",
    prompt: "",
    cron: "0 9 * * *",
    timeZone,
    cwd: workspaces[0]?.cwd ?? "",
    provider,
    model: "",
    reasoningEffort: "",
    mode: usedMode(
      modeChoices(provider, catalogs.find((c) => c.provider === provider)),
      defaultScheduleMode(provider),
    ),
    endDate: "",
    maxRuns: "",
    archiveOnFinish: true,
  };
}

export function toRequest(form: ScheduleFormState): CreateScheduleRequest {
  return {
    name: form.name.trim() || null,
    prompt: form.prompt.trim(),
    cron: form.cron.trim(),
    timeZone: form.timeZone,
    cwd: form.cwd,
    provider: form.provider,
    model: form.model || null,
    reasoningEffort: form.reasoningEffort || null,
    mode: form.mode,
    endDate: form.endDate || null,
    maxRuns: form.maxRuns ? Number(form.maxRuns) : null,
    archiveOnFinish: form.archiveOnFinish,
  };
}

/**
 * The fields the form changed. The rest may have changed elsewhere while it was open, and sending
 * them would put the old values back. A wider access mode sends them all: what runs with more
 * access is then what the form showed, not a later edit the user never saw.
 */
export function toUpdate(
  start: ScheduleFormState,
  form: ScheduleFormState,
): UpdateScheduleRequest {
  const before = toRequest(start);
  const after = toRequest(form);
  if (ACCESS_RANK[form.mode] > ACCESS_RANK[start.mode]) return after;
  const changed = new Set(
    (Object.keys(after) as (keyof typeof after)[]).filter((key) => after[key] !== before[key]),
  );
  // A model and an effort belong to their provider, so the three travel together.
  const picked = ["provider", "model", "reasoningEffort"] as const;
  if (picked.some((key) => changed.has(key))) for (const key of picked) changed.add(key);
  return Object.fromEntries([...changed].map((key) => [key, after[key]]));
}

/** What choosing an entry of the model list changes. */
export function pickModel(
  form: ScheduleFormState,
  value: string,
  catalogs: readonly ProviderCatalogSnapshot[],
) {
  const picked = parseModelValue(value);
  // Antigravity's model IDs name their effort, and another provider has other efforts.
  const keeps = picked.provider === form.provider && picked.provider !== "antigravity";
  const mode =
    picked.provider === form.provider
      ? form.mode
      : switchMode(
          picked.provider,
          modeChoices(picked.provider, catalogs.find((c) => c.provider === picked.provider)),
          form.mode,
        );
  const levels = effortLevels(catalogs, { ...picked, reasoningEffort: "" });
  return {
    ...picked,
    reasoningEffort: keeps && levels.includes(form.reasoningEffort) ? form.reasoningEffort : "",
    // Another provider has other modes, and gets none that allows more where it has the choice.
    ...(mode === form.mode ? {} : { mode }),
  };
}

/** Folders to offer: the projects, plus the schedule's own folder when it is none of them. */
export function folderChoices(
  workspaces: readonly WorkspaceRecord[],
  current: string,
): Choice[] {
  const choices = workspaces.map((w) => ({ value: w.cwd, label: w.name }));
  if (current && !workspaces.some((w) => w.cwd === current)) {
    choices.push({ value: current, label: current });
  }
  return choices;
}

export const modelValue = (provider: ChatSessionProvider, model: string) => `${provider}|${model}`;

export function parseModelValue(value: string): { provider: ChatSessionProvider; model: string } {
  const split = value.indexOf("|");
  return {
    provider: value.slice(0, split) as ChatSessionProvider,
    model: value.slice(split + 1),
  };
}

/** Every provider that can run now, with its models, and the current pick whatever its state. */
export function modelChoices(
  catalogs: readonly ProviderCatalogSnapshot[],
  current: { provider: ChatSessionProvider; model: string },
): Choice[] {
  const choices: Choice[] = [];
  for (const provider of catalogProviders(catalogs, current.provider)) {
    const catalog = catalogs.find((c) => c.provider === provider);
    const usable = Boolean(catalog?.enabled && catalog.available);
    if (!usable && provider !== current.provider) continue;
    const label = providerName(provider);
    const usual = catalog?.models.find((m) => m.isDefault)?.label;
    choices.push({
      value: modelValue(provider, ""),
      label: `${label} · ${usual ? `Default (${usual})` : "Default model"}`,
    });
    for (const model of modelOptions(provider, catalog?.models ?? [], current.model)) {
      choices.push({ value: modelValue(provider, model.id), label: `${label} · ${model.label}` });
    }
  }
  const wanted = modelValue(current.provider, current.model);
  if (!choices.some((c) => c.value === wanted)) {
    choices.push({ value: wanted, label: `${providerName(current.provider)} · ${current.model}` });
  }
  return choices;
}

/** The effort a run gets when the schedule names none, where the CLI says so. */
export function usualEffort(
  catalogs: readonly ProviderCatalogSnapshot[],
  current: { provider: ChatSessionProvider; model: string },
): string | undefined {
  const models = catalogs.find((c) => c.provider === current.provider)?.models ?? [];
  const model = models.find((m) => (current.model ? m.id === current.model : m.isDefault));
  return model?.defaultReasoningLevel;
}

export function effortLevels(
  catalogs: readonly ProviderCatalogSnapshot[],
  current: { provider: ChatSessionProvider; model: string; reasoningEffort: string },
): string[] {
  const models = catalogs.find((c) => c.provider === current.provider)?.models ?? [];
  // Antigravity applies an effort only with a model, so its default model offers none.
  const fallback =
    current.provider === "antigravity" ? undefined : models.find((m) => m.isDefault);
  const model = current.model ? models.find((m) => m.id === current.model) : fallback;
  const levels = model?.supportsReasoningEffort ? model.reasoningLevels : [];
  const chosen = current.reasoningEffort;
  return chosen && !levels.includes(chosen) ? [...levels, chosen] : levels;
}
