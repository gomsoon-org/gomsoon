/** The dialog that makes a new schedule or changes one. */
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  MAX_SCHEDULE_PROMPT_CHARS,
  type ProviderCatalogSnapshot,
  type SandboxMode,
  type Schedule,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { createSchedule, updateSchedule } from "../api";
import { modeChoices, modeText } from "../lib/chat-options";
import { effortLabel } from "../lib/providers";
import {
  CRON_PRESETS,
  describeCron,
  formatWhen,
  previewOneShot,
  previewRuns,
} from "./format";
import {
  effortLevels,
  folderChoices,
  initialForm,
  modelChoices,
  modelValue,
  effortModel,
  pickModel,
  timeZoneChoices,
  toRequest,
  toUpdate,
  type ScheduleFormState,
} from "./form-model";
import { useBackHandler } from "../lib/back-stack";

export interface ScheduleFormDialogProps {
  /** Null makes a new one. */
  schedule: Schedule | null;
  workspaces: readonly WorkspaceRecord[];
  catalogs: readonly ProviderCatalogSnapshot[];
  onClose: () => void;
  onSaved: (schedule: Schedule) => void;
}

const AFTER_PRESETS = ["15m", "30m", "1h", "2h"] as const;

/** What the timing field means, and when it would run next. */
export function TimingPreview(props: { form: ScheduleFormState; now: Date; runCount?: number }) {
  const { form, now } = props;
  if (form.kind === "once") {
    const preview = previewOneShot(
      { mode: form.oneShotMode, after: form.after, at: form.at, timeZone: form.timeZone },
      now,
    );
    if ("error" in preview) {
      return (
        <p className="sch-preview error" role="status">
          {preview.error}
        </p>
      );
    }
    const when = formatWhen(preview.runAt, form.timeZone, now);
    return (
      <p className="sch-preview" role="status">
        Runs once: {when} ({form.timeZone})
      </p>
    );
  }
  const runsLeft = form.maxRuns ? Math.max(0, Number(form.maxRuns) - (props.runCount ?? 0)) : null;
  const preview = previewRuns(
    { cron: form.cron, timeZone: form.timeZone, endDate: form.endDate || null, runsLeft },
    now,
  );
  if ("error" in preview) {
    return (
      <p className="sch-preview error" role="status">
        {preview.error}
      </p>
    );
  }
  const words = describeCron(form.cron);
  const times = preview.times.map((time) =>
    formatWhen(time, form.timeZone, now).replace(/^(Today|Tomorrow)/, (day) => day.toLowerCase()),
  );
  const never =
    runsLeft === 0
      ? "The run limit is used up."
      : form.endDate
        ? "No time left to run before the end date."
        : "This expression never comes due.";
  return (
    <p className={times.length ? "sch-preview" : "sch-preview error"} role="status">
      {words === form.cron.trim() ? "" : `${words}. `}
      {times.length ? `Next: ${times.join(", ")}` : never}
    </p>
  );
}

export function ScheduleFormDialog(props: ScheduleFormDialogProps) {
  const { schedule, workspaces, catalogs } = props;
  const [start] = useState(() => initialForm(schedule, workspaces, catalogs));
  const [form, setForm] = useState(start);
  const [custom, setCustom] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keptOpen, setKeptOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cronRef = useRef<HTMLInputElement>(null);
  const change = (patch: Partial<ScheduleFormState>) => setForm((prev) => ({ ...prev, ...patch }));
  const now = new Date();

  const nameRef = useRef<HTMLInputElement>(null);
  // Closed before it leaves the page, so that the browser puts the focus back where it was.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    nameRef.current?.focus();
    return () => dialog?.close();
  }, []);

  // Escape never throws typed work away; Cancel does.
  const dismiss = () => {
    if (JSON.stringify(form) === JSON.stringify(start)) props.onClose();
    else setKeptOpen(true);
  };
  useBackHandler(true, dismiss);

  useEffect(() => {
    if (form.kind !== "cron") {
      cronRef.current?.setCustomValidity("");
      return;
    }
    const preview = previewRuns({ cron: form.cron, timeZone: form.timeZone, endDate: null }, now, 1);
    cronRef.current?.setCustomValidity("error" in preview ? preview.error : "");
  }, [form.kind, form.cron, form.timeZone]);

  const preset = CRON_PRESETS.find((p) => p.cron === form.cron.trim())?.cron;
  const levels = effortLevels(catalogs, form);
  const selectedModel = effortModel(catalogs, form);
  const usual = selectedModel?.defaultReasoningLevel;
  const folders = folderChoices(workspaces, form.cwd);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      props.onSaved(
        schedule
          ? await updateSchedule(schedule.id, toUpdate(start, form))
          : await createSchedule(toRequest(form)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="gm-dialog sch-dialog"
      aria-labelledby="sch-form-title"
      // A browser lets a page refuse only one close request in a row, so the key is stopped here.
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        dismiss();
      }}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onClose={(event) => {
        if (!event.currentTarget.open) props.onClose();
      }}
    >
      <form className="gm-dialog-card sch-form" onSubmit={(event) => void submit(event)}>
        <h2 id="sch-form-title">{schedule ? "Edit schedule" : "New schedule"}</h2>
        <div className="sch-form-body">
          <label className="sch-field">
            <span>Name (optional)</span>
            <input
              ref={nameRef}
              className="gm-input"
              maxLength={120}
              value={form.name}
              onChange={(e) => change({ name: e.target.value })}
            />
          </label>
          <label className="sch-field">
            <span>Prompt</span>
            <textarea
              className="gm-input"
              rows={5}
              required
              maxLength={MAX_SCHEDULE_PROMPT_CHARS}
              value={form.prompt}
              onChange={(e) => change({ prompt: e.target.value })}
            />
          </label>

          <fieldset className="sch-timing">
            <legend className="sr-only">When to run</legend>
            <div className="sch-kind-toggle" role="group" aria-label="Schedule type">
              <button
                type="button"
                className={form.kind === "once" ? "active" : undefined}
                aria-pressed={form.kind === "once"}
                onClick={() => change({ kind: "once" })}
              >
                One-shot
              </button>
              <button
                type="button"
                className={form.kind === "cron" ? "active" : undefined}
                aria-pressed={form.kind === "cron"}
                onClick={() => change({ kind: "cron" })}
              >
                Recurring (Cron)
              </button>
            </div>

            {form.kind === "once" ? (
              <>
                <div className="sch-oneshot-modes">
                  <label className="sch-radio">
                    <input
                      type="radio"
                      name="sch-oneshot-mode"
                      checked={form.oneShotMode === "after"}
                      onChange={() => change({ oneShotMode: "after" })}
                    />
                    After duration
                  </label>
                  <label className="sch-radio">
                    <input
                      type="radio"
                      name="sch-oneshot-mode"
                      checked={form.oneShotMode === "at"}
                      onChange={() => change({ oneShotMode: "at" })}
                    />
                    At specific time
                  </label>
                </div>
                {form.oneShotMode === "after" ? (
                  <div className="sch-field">
                    <label className="sch-field">
                      <span>Run after</span>
                      <input
                        className="gm-input gm-mono"
                        required
                        placeholder="30m, 2h, 1h30m"
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                        value={form.after}
                        onChange={(e) => change({ after: e.target.value })}
                      />
                    </label>
                    <div className="sch-after-chips" role="group" aria-label="Quick durations">
                      {AFTER_PRESETS.map((presetValue) => (
                        <button
                          key={presetValue}
                          type="button"
                          className={`sch-after-chip${form.after.trim() === presetValue ? " active" : ""}`}
                          onClick={() => change({ after: presetValue })}
                        >
                          {presetValue}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <label className="sch-field">
                    <span>Run at</span>
                    <input
                      type="datetime-local"
                      className="gm-input gm-mono"
                      required
                      value={form.at}
                      onChange={(e) => change({ at: e.target.value })}
                    />
                  </label>
                )}
              </>
            ) : (
              <>
                <label className="sch-field">
                  <span>Repeat</span>
                  <select
                    className="gm-input"
                    value={custom ? "custom" : (preset ?? "custom")}
                    onChange={(e) => {
                      setCustom(e.target.value === "custom");
                      if (e.target.value !== "custom") change({ cron: e.target.value });
                    }}
                  >
                    <option value="custom">Custom (cron)</option>
                    {CRON_PRESETS.map((p) => (
                      <option key={p.cron} value={p.cron}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="sch-field">
                  <span>Cron expression</span>
                  <input
                    ref={cronRef}
                    className="gm-input gm-mono"
                    required
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    value={form.cron}
                    onChange={(e) => change({ cron: e.target.value })}
                  />
                </label>
              </>
            )}
            <TimingPreview form={form} now={now} runCount={schedule?.runCount} />
          </fieldset>

          <div className="sch-two">
            <label className="sch-field">
              <span>Time zone</span>
              <select
                className="gm-input"
                value={form.timeZone}
                onChange={(e) => change({ timeZone: e.target.value })}
              >
                {timeZoneChoices(form.timeZone).map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </label>
            <label className="sch-field">
              <span>Project</span>
              <select
                className="gm-input"
                required
                value={form.cwd}
                onChange={(e) => change({ cwd: e.target.value })}
              >
                {folders.length === 0 && <option value="">Add a project first</option>}
                {folders.map((folder) => (
                  <option key={folder.value} value={folder.value}>
                    {folder.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="sch-two">
            <label className="sch-field">
              <span>Model</span>
              <select
                className="gm-input"
                value={modelValue(form.provider, form.model)}
                onChange={(e) => change(pickModel(form, e.target.value, catalogs))}
              >
                {modelChoices(catalogs, form).map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="sch-field">
              <span>Permissions</span>
              <select
                className="gm-input"
                value={form.mode}
                onChange={(e) => change({ mode: e.target.value as ScheduleFormState["mode"] })}
              >
                {modeChoices(
                  form.provider,
                  catalogs.find((c) => c.provider === form.provider),
                  form.mode,
                ).map((mode) => (
                  <option key={mode} value={mode}>
                    {modeText(form.provider, mode).label}
                  </option>
                ))}
              </select>
              <small>
                {modeText(form.provider, form.mode).detail}
                {(form.mode === "ask" || form.mode === "edits") &&
                  ". A run waits until you answer its questions"}
              </small>
            </label>
          </div>

          <label className={`sch-autoreview-box${form.autoReview ? " checked" : ""}`}>
            <input
              type="checkbox"
              checked={form.autoReview}
              onChange={(e) => change({ autoReview: e.target.checked })}
            />
            <span className="sch-autoreview-copy">
              <strong>Auto-review permission requests</strong>
              <small>
                Evaluates request intent only (tool output stripped). Uncertain or failed checks
                fall back to manual approval.
              </small>
            </span>
          </label>

          <div className="sch-two">
            <label className="sch-field">
              <span>OS write sandbox (macOS)</span>
              <select
                className="gm-input"
                value={form.sandboxMode}
                onChange={(e) => change({ sandboxMode: e.target.value as "" | SandboxMode })}
              >
                <option value="">
                  Inherit workspace (
                  {workspaces.find((w) => w.cwd === form.cwd)?.sandboxMode === "workspace-write"
                    ? "Workspace-Write"
                    : "Off"}
                  )
                </option>
                <option value="off">Off</option>
                <option value="workspace-write">Workspace-Write</option>
              </select>
              <small>
                Restricts writes to the active worktree and temp dirs. Aborts if sandbox startup fails.
              </small>
            </label>
          </div>

          {levels.length > 0 && (
            <div className="sch-two">
              <label className="sch-field">
                <span>Effort</span>
                <select
                  className="gm-input"
                  value={form.reasoningEffort}
                  onChange={(e) => change({ reasoningEffort: e.target.value })}
                >
                  <option value="">{usual ? `Default (${effortLabel(usual, selectedModel)})` : "Default effort"}</option>
                  {levels.map((level) => (
                    <option key={level} value={level}>
                      {effortLabel(level, selectedModel)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {form.kind === "cron" && (
            <div className="sch-two">
              <label className="sch-field">
                <span>End date (optional)</span>
                <input
                  type="date"
                  className="gm-input"
                  value={form.endDate}
                  onChange={(e) => change({ endDate: e.target.value })}
                />
              </label>
              <label className="sch-field">
                <span>Run limit (optional)</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="gm-input"
                  placeholder="No limit"
                  value={form.maxRuns}
                  onChange={(e) => change({ maxRuns: e.target.value })}
                />
                {schedule && schedule.runCount > 0 && (
                  <small>Runs so far: {schedule.runCount}</small>
                )}
              </label>
            </div>
          )}

          <label className="sch-check">
            <input
              type="checkbox"
              checked={form.archiveOnFinish}
              onChange={(e) => change({ archiveOnFinish: e.target.checked })}
            />
            Archive the chat when a run finishes
          </label>
        </div>

        {error && (
          <div className="gm-banner error sch-form-error" role="alert">
            {error}
          </div>
        )}
        {keptOpen && !error && (
          <p className="sch-muted sch-form-error" role="status">
            Press Cancel to discard your changes.
          </p>
        )}
        <div className="sch-form-footer">
          <button type="button" className="gm-ghost-btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="gm-primary-btn" disabled={saving}>
            {schedule ? "Save changes" : "Create schedule"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
