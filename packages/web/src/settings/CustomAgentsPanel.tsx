import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { fetchCustomAgents, saveCustomAgent } from "../api";
import {
  agentInput,
  changesCommand,
  draftOf,
  validateAgentDraft,
  type AgentDraft,
  type AgentDraftErrors,
  type CustomAgent,
  type CustomAgentInput,
  type EnvRow,
} from "../lib/custom-agents";
import { PlusIcon } from "./icons";
import { ToggleSwitch } from "./ToggleSwitch";

/** `base` is the agent being edited, as it was when the form opened. Missing for a new one. */
interface Editing {
  base?: CustomAgent;
  draft: AgentDraft;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function CustomAgentsPanel({ onChanged }: { onChanged: () => void }) {
  const [agents, setAgents] = useState<CustomAgent[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<{ message: string; conflict: boolean } | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [errors, setErrors] = useState<AgentDraftErrors>({});
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setAgents(await fetchCustomAgents());
    } catch (error) {
      setLoadError(messageOf(error));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (input: CustomAgentInput): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      setAgents(await saveCustomAgent(input));
      onChanged();
      return true;
    } catch (error) {
      setSaveError({
        message: messageOf(error),
        conflict: (error as { status?: number }).status === 409,
      });
      // The agent may have changed elsewhere, or been saved although the reply was lost.
      await load();
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const openForm = (base?: CustomAgent) => {
    setErrors({});
    setSaveError(null);
    setEditing({ base, draft: draftOf(base) });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const { base, draft } = editing;
    const found = validateAgentDraft(draft);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const input = agentInput(draft, base);
    if (await save(input)) setEditing(null);
  };

  const setEnabled = (agent: CustomAgent, enabled: boolean) => {
    if (
      !enabled &&
      !window.confirm(`Disable ${agent.name}? It stops immediately, including any reply in progress.`)
    ) {
      return;
    }
    void save({ ...agentInput(draftOf(agent), agent), enabled });
  };

  return (
    <div className="gm-setting-stack">
      <div className="pa-summary">
        <span className="gm-setting-desc">
          Agents that speak the Agent Client Protocol (ACP). They run on this Mac with your access, so
          add only programs you trust.
        </span>
        {!editing && agents && (
          <button type="button" className="gm-primary-btn pa-add-btn" onClick={() => openForm()}>
            <PlusIcon size={13} />
            <span>Add agent</span>
          </button>
        )}
      </div>

      {saveError && (
        <div className="gm-banner error" role="alert">
          <span>
            Could not save: {saveError.message}
            {saveError.conflict && editing?.base
              ? " Cancel and edit again to start from the saved agent."
              : ""}
          </span>
        </div>
      )}
      {loadError && (
        <div className="gm-banner error" role="alert">
          <span>Could not load custom agents: {loadError}</span>
          <button type="button" className="gm-ghost-btn gm-small-btn" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {editing ? (
        <AgentForm
          editing={editing}
          errors={errors}
          saving={saving}
          onChange={(draft) => setEditing({ ...editing, draft })}
          onCancel={() => {
            setSaveError(null);
            setEditing(null);
          }}
          onSubmit={submit}
        />
      ) : agents === null ? (
        !loadError && (
          <div className="gm-setting-stack" aria-busy="true" aria-label="Loading custom agents">
            <div className="gm-skeleton-row" />
          </div>
        )
      ) : agents.length === 0 ? (
        <div className="gm-empty-well">No custom agents yet.</div>
      ) : (
        agents.map((agent) => (
          <div key={agent.id} className="gm-setting-row">
            <div className="pa-agent-main">
              <div className="gm-setting-label">
                <span>{agent.name}</span>
                {!agent.enabled && <span className="gm-pill">Disabled</span>}
              </div>
              <div className="gm-setting-desc gm-mono">{agent.executable}</div>
            </div>
            <div className="pa-actions">
              <button
                type="button"
                className="gm-ghost-btn gm-small-btn"
                aria-label={`Edit ${agent.name}`}
                disabled={saving}
                onClick={() => openForm(agent)}
              >
                Edit
              </button>
              <ToggleSwitch
                checked={agent.enabled}
                disabled={saving}
                label={`Enable ${agent.name}`}
                onChange={(next) => setEnabled(agent, next)}
              />
            </div>
          </div>
        ))
      )}
    </div>
  );
}

function AgentForm({
  editing: { base, draft },
  errors,
  saving,
  onChange,
  onCancel,
  onSubmit,
}: {
  editing: Editing;
  errors: AgentDraftErrors;
  saving: boolean;
  onChange: (draft: AgentDraft) => void;
  onCancel: () => void;
  onSubmit: (event: FormEvent) => void;
}) {
  const setRow = (index: number, patch: Partial<EnvRow>) =>
    onChange({
      ...draft,
      env: draft.env.map((row, at) => (at === index ? { ...row, ...patch } : row)),
    });

  return (
    <form
      className="pa-auth-card"
      aria-label={base ? `Edit ${base.name}` : "Add agent"}
      onSubmit={onSubmit}
    >
      <span className="pa-auth-title">{base ? `Edit ${base.name}` : "Add agent"}</span>

      <label className="pa-agent-field">
        <span className="gm-setting-desc">Name</span>
        <input
          type="text"
          className="gm-input"
          aria-label="Name"
          maxLength={100}
          autoFocus
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
        {errors.name && <span className="gm-field-error">{errors.name}</span>}
      </label>

      <label className="pa-agent-field">
        <span className="gm-setting-desc">Executable: a full path, or a program name on PATH</span>
        <input
          type="text"
          className="gm-input gm-mono"
          aria-label="Executable"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={draft.executable}
          onChange={(e) => onChange({ ...draft, executable: e.target.value })}
        />
        {errors.executable && <span className="gm-field-error">{errors.executable}</span>}
      </label>

      <label className="pa-agent-field">
        <span className="gm-setting-desc">
          Arguments, one per line, without quotes. Put secrets in environment variables.
        </span>
        <textarea
          className="gm-textarea gm-mono"
          aria-label="Arguments"
          rows={3}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={draft.args}
          onChange={(e) => onChange({ ...draft, args: e.target.value })}
        />
      </label>

      <div className="pa-agent-field">
        <span className="gm-setting-desc">Environment variables</span>
        {draft.env.map((row, index) => (
          // Rows are only appended or removed, and their inputs are controlled.
          <div key={index} className="pa-agent-env">
            <input
              type="text"
              className="gm-input gm-mono"
              aria-label={`Variable ${index + 1} name`}
              placeholder="NAME"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={row.saved !== undefined}
              value={row.key}
              onChange={(e) => setRow(index, { key: e.target.value })}
            />
            <input
              type="password"
              className="gm-input gm-mono"
              aria-label={`Variable ${index + 1} value`}
              placeholder={row.saved === null ? "Saved. Type to replace" : "Value"}
              autoComplete="new-password"
              value={row.value}
              onChange={(e) => setRow(index, { value: e.target.value })}
            />
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              aria-label={`Remove variable ${index + 1}`}
              onClick={() => onChange({ ...draft, env: draft.env.filter((_, at) => at !== index) })}
            >
              Remove
            </button>
          </div>
        ))}
        {errors.env && <span className="gm-field-error">{errors.env}</span>}
        <button
          type="button"
          className="gm-ghost-btn gm-small-btn pa-agent-add-var"
          onClick={() => onChange({ ...draft, env: [...draft.env, { key: "", value: "" }] })}
        >
          Add variable
        </button>
      </div>

      {base && changesCommand(agentInput(draft, base), base) && (
        <p className="gm-setting-desc">Before continuing an earlier chat, you will be asked whether to share its history with this command.</p>
      )}
      <div className="pa-actions">
        <button type="submit" className="gm-primary-btn pa-add-btn" disabled={saving}>
          {saving ? "Saving…" : "Save agent"}
        </button>
        <button type="button" className="gm-ghost-btn" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
