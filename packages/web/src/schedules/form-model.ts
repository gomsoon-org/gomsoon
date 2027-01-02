/** What the schedule form holds, and the request it sends. */
import {
  ACCESS_RANK,
  defaultScheduleMode,
  type ChatSessionProvider,
  type CreateScheduleRequest,
  type ProviderCatalogSnapshot,
  type SandboxMode,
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
  kind: "cron" | "once";
  oneShotMode: "after" | "at";
  after: string;
  at: string;
  cron: string;
  timeZone: string;
  cwd: string;
  provider: ChatSessionProvider;
  /** Empty means the provider's default. */
  model: string;
  reasoningEffort: string;
  mode: Schedule["mode"];
  /** Empty means inherit the workspace default. */
  sandboxMode: "" | SandboxMode;
  endDate: string;
  maxRuns: string;
  archiveOnFinish: boolean;
  autoReview: boolean;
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

function toLocalDateTimeInput(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts: Record<string, string> = {};
    for (const part of new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date)) {
      if (part.type !== "literal") parts[part.type] = part.value;
    }
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  } catch {
    return "";
  }
}

export function initialForm(
  schedule: Schedule | null,
  workspaces: readonly WorkspaceRecord[],
  catalogs: readonly ProviderCatalogSnapshot[],
  timeZone = localTimeZone(),
): ScheduleFormState {
  if (schedule) {
    const isOnce = schedule.kind === "once";
    return {
      name: schedule.name ?? "",
      prompt: schedule.prompt,
      kind: isOnce ? "once" : "cron",
      oneShotMode: "at",
      after: "30m",
      at: isOnce && schedule.runAt ? toLocalDateTimeInput(schedule.runAt, schedule.timeZone) : "",
      cron: schedule.cron ?? "0 9 * * *",
      timeZone: schedule.timeZone,
      cwd: schedule.cwd,
      provider: schedule.provider,
      model: schedule.model ?? "",
      reasoningEffort: schedule.reasoningEffort ?? "",
      mode: schedule.mode,
      sandboxMode: schedule.sandboxMode ?? "",
      endDate: schedule.endDate ?? "",
      maxRuns: isOnce ? "" : schedule.maxRuns === null ? "" : String(schedule.maxRuns),
      archiveOnFinish: schedule.archiveOnFinish,
      autoReview: schedule.autoReview ?? false,
    };
  }
  const usable = catalogProviders(catalogs).find((id) =>
    catalogs.some((c) => c.provider === id && c.enabled && c.available),
  );
  const provider = usable ?? "claude";
  const defaultAt = toLocalDateTimeInput(new Date(Date.now() + 3_600_000).toISOString(), timeZone);
  return {
    name: "",
    prompt: "",
    kind: "cron",
    oneShotMode: "after",
    after: "30m",
    at: defaultAt,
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
    sandboxMode: "",
    endDate: "",
    maxRuns: "",
    archiveOnFinish: true,
    autoReview: false,
  };
}

export function toRequest(form: ScheduleFormState): CreateScheduleRequest {
  const base = {
    name: form.name.trim() || null,
    prompt: form.prompt.trim(),
    timeZone: form.timeZone,
    cwd: form.cwd,
    provider: form.provider,
    model: form.model || null,
    reasoningEffort: form.reasoningEffort || null,
    mode: form.mode,
    sandboxMode: form.sandboxMode || null,
    archiveOnFinish: form.archiveOnFinish,
    autoReview: form.autoReview,
  };
  if (form.kind === "once") {
    return {
      ...base,
      ...(form.oneShotMode === "after"
        ? { after: form.after.trim() }
        : { at: form.at.trim() }),
      maxRuns: 1,
      endDate: null,
    };
  }
  return {
    ...base,
    cron: form.cron.trim(),
    endDate: form.endDate || null,
    maxRuns: form.maxRuns ? Number(form.maxRuns) : null,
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
  const keys = new Set([
    ...(Object.keys(before) as (keyof CreateScheduleRequest)[]),
    ...(Object.keys(after) as (keyof CreateScheduleRequest)[]),
  ]);
  const changed = new Set<keyof UpdateScheduleRequest>();
  for (const key of keys) {
    if (key === "cron" || key === "at" || key === "after") continue;
    if (after[key] !== before[key]) changed.add(key);
  }
  const timingChanged =
    start.kind !== form.kind ||
    (form.kind === "cron"
      ? form.cron.trim() !== start.cron.trim()
      : form.oneShotMode !== start.oneShotMode ||
        (form.oneShotMode === "after"
          ? form.after.trim() !== start.after.trim()
          : form.at.trim() !== start.at.trim() || form.timeZone !== start.timeZone));
  if (timingChanged) {
    if (form.kind === "cron") changed.add("cron");
    else if (form.oneShotMode === "after") changed.add("after");
    else changed.add("at");
  }
  // A model and an effort belong to their provider, so the three travel together.
  const picked = ["provider", "model", "reasoningEffort"] as const;
  if (picked.some((key) => changed.has(key))) for (const key of picked) changed.add(key);
  const update: UpdateScheduleRequest = {};
  for (const key of changed) {
    (update as Record<keyof UpdateScheduleRequest, unknown>)[key] = after[key];
  }
  return update;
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

/** The selected model, or the provider default when the schedule names none. */
export function effortModel(
  catalogs: readonly ProviderCatalogSnapshot[],
  current: { provider: ChatSessionProvider; model: string },
) {
  const models = catalogs.find((c) => c.provider === current.provider)?.models ?? [];
  return models.find((m) => (current.model ? m.id === current.model : m.isDefault));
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
