/** Settings section for host permission rules, opt-in auto-review, and runaway loop guard. */
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  CHAT_PROVIDER_IDS,
  type ChatSessionProvider,
  type HostPermissionRule,
  type HostSafetyConfig,
  type HostSafetyConfigPatch,
  type PermissionRuleEffect,
  type PermissionToolCategory,
  type RedactedDaemonConfig,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import { fetchDaemonConfig, patchDaemonConfig } from "../api";
import { providerName } from "../lib/provider-labels";
import { ToggleSwitch } from "./ToggleSwitch";

const DEFAULT_SAFETY: HostSafetyConfig = {
  permissionRules: [],
  autoReview: {
    provider: null,
    model: null,
    timeoutMs: 15_000,
    enabledWorkspaces: [],
  },
  loopGuard: {
    enabled: true,
    maxConsecutiveFailures: 3,
  },
};

const CATEGORY_LABELS: Record<PermissionToolCategory, string> = {
  any: "Any tool",
  command: "Command",
  read: "Read",
  edit: "Edit",
  search: "Search",
  subagent: "Subagent",
  plan: "Plan",
  other: "Other",
};

const CATEGORIES: readonly PermissionToolCategory[] = [
  "any",
  "command",
  "read",
  "edit",
  "search",
  "subagent",
  "plan",
  "other",
];

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeRuleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `rule-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `rule-${Math.random().toString(36).slice(2, 10)}`;
}

export interface SafetySettingsProps {
  rowClass: (controlId: string, opts?: { col?: boolean; stackMobile?: boolean }) => string;
  workspaces: readonly WorkspaceRecord[];
  liveSafety: HostSafetyConfig | null;
  onConfigSynced: (config: RedactedDaemonConfig) => void;
}

export function SafetySettings({
  rowClass,
  workspaces,
  liveSafety,
  onConfigSynced,
}: SafetySettingsProps) {
  const [safety, setSafety] = useState<HostSafetyConfig>(liveSafety ?? DEFAULT_SAFETY);
  const [loaded, setLoaded] = useState(liveSafety !== null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Add-rule inline form state
  const [newEffect, setNewEffect] = useState<PermissionRuleEffect>("deny");
  const [newCategory, setNewCategory] = useState<PermissionToolCategory>("command");
  const [newCommandPattern, setNewCommandPattern] = useState("");
  const [newPathScope, setNewPathScope] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Local text inputs committed on blur / Enter
  const [modelDraft, setModelDraft] = useState(liveSafety?.autoReview.model ?? "");
  const [thresholdDraft, setThresholdDraft] = useState(
    String(liveSafety?.loopGuard.maxConsecutiveFailures ?? 3),
  );

  useEffect(() => {
    if (liveSafety) {
      setSafety(liveSafety);
      setModelDraft(liveSafety.autoReview.model ?? "");
      setThresholdDraft(String(liveSafety.loopGuard.maxConsecutiveFailures));
      setLoaded(true);
    }
  }, [liveSafety]);

  useEffect(() => {
    let active = true;
    fetchDaemonConfig().then(
      (cfg) => {
        if (!active) return;
        setSafety(cfg.safety);
        setModelDraft(cfg.safety.autoReview.model ?? "");
        setThresholdDraft(String(cfg.safety.loopGuard.maxConsecutiveFailures));
        setLoaded(true);
      },
      (err: unknown) => {
        if (!active) return;
        setError(errText(err));
        setLoaded(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const savePatch = async (patch: HostSafetyConfigPatch) => {
    setSaving(true);
    setError(null);
    try {
      const updated = await patchDaemonConfig({ safety: patch });
      setSafety(updated.safety);
      setModelDraft(updated.safety.autoReview.model ?? "");
      setThresholdDraft(String(updated.safety.loopGuard.maxConsecutiveFailures));
      onConfigSynced(updated);
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAddRule = async (event: FormEvent) => {
    event.preventDefault();
    const commandPattern = newCommandPattern.trim();
    const pathScope = newPathScope.trim();
    if (!commandPattern && !pathScope && newCategory === "any") {
      setFormError("Enter a command pattern, path scope, or choose a specific tool category.");
      return;
    }
    setFormError(null);
    const nextRule: HostPermissionRule = {
      id: makeRuleId(),
      enabled: true,
      effect: newEffect,
      category: newCategory,
      ...(commandPattern ? { commandPattern } : {}),
      ...(pathScope ? { pathScope } : {}),
    };
    await savePatch({
      permissionRules: [...safety.permissionRules, nextRule],
    });
    setNewCommandPattern("");
    setNewPathScope("");
  };

  const handleToggleRule = (ruleId: string, enabled: boolean) => {
    void savePatch({
      permissionRules: safety.permissionRules.map((rule) =>
        rule.id === ruleId ? { ...rule, enabled } : rule,
      ),
    });
  };

  const handleDeleteRule = (ruleId: string) => {
    void savePatch({
      permissionRules: safety.permissionRules.filter((rule) => rule.id !== ruleId),
    });
  };

  const handleProviderChange = (raw: string) => {
    const provider = raw ? (raw as ChatSessionProvider) : null;
    void savePatch({ autoReview: { provider } });
  };

  const commitModelOverride = () => {
    const next = modelDraft.trim() || null;
    if (next === safety.autoReview.model) return;
    void savePatch({ autoReview: { model: next } });
  };

  const handleToggleWorkspace = (cwd: string, nextEnabled: boolean) => {
    const current = safety.autoReview.enabledWorkspaces;
    const next = nextEnabled
      ? current.includes(cwd)
        ? current
        : [...current, cwd]
      : current.filter((item) => item !== cwd);
    void savePatch({ autoReview: { enabledWorkspaces: next } });
  };

  const commitThreshold = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 2 || parsed > 20) {
      setThresholdDraft(String(safety.loopGuard.maxConsecutiveFailures));
      return;
    }
    if (parsed === safety.loopGuard.maxConsecutiveFailures) return;
    void savePatch({ loopGuard: { maxConsecutiveFailures: parsed } });
  };

  const workspaceEntries = useMemo(() => {
    const enabledSet = new Set(safety.autoReview.enabledWorkspaces);
    const seen = new Set<string>();
    const list: Array<{ cwd: string; enabled: boolean }> = [];
    for (const ws of workspaces) {
      if (ws.archivedAt && !enabledSet.has(ws.cwd)) continue;
      if (seen.has(ws.cwd)) continue;
      seen.add(ws.cwd);
      list.push({ cwd: ws.cwd, enabled: enabledSet.has(ws.cwd) });
    }
    for (const cwd of safety.autoReview.enabledWorkspaces) {
      if (seen.has(cwd)) continue;
      seen.add(cwd);
      list.push({ cwd, enabled: true });
    }
    return list;
  }, [workspaces, safety.autoReview.enabledWorkspaces]);

  return (
    <div className="gm-setting-stack">
      {error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <h2 className="gm-section-label">Host permission rules</h2>
      <div
        className={rowClass("ctrl-safety-rules", { col: true })}
        data-control-id="ctrl-safety-rules"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">Precedence: Deny &gt; Ask &gt; Allow</div>
          <div className="gm-setting-desc">
            Evaluated on every host permission request across built-in and custom agents.
          </div>
        </div>

        {!loaded ? (
          <div className="gm-setting-desc">Loading rules…</div>
        ) : safety.permissionRules.length === 0 ? (
          <div className="gm-safety-empty">
            No host permission rules configured. Add a deny, ask, or allow rule below.
          </div>
        ) : (
          <div className="gm-safety-rule-list">
            {safety.permissionRules.map((rule) => {
              const title =
                rule.commandPattern ||
                rule.pathScope ||
                rule.name ||
                CATEGORY_LABELS[rule.category];
              const scopeText = rule.pathScope || "All paths";
              const effectNote =
                rule.effect === "deny"
                  ? "Overrides full/auto mode"
                  : rule.effect === "ask"
                    ? "Always prompt user"
                    : null;
              return (
                <div
                  key={rule.id}
                  className={`gm-safety-rule-row${rule.enabled ? "" : " disabled"}`}
                >
                  <div className="gm-safety-rule-info">
                    <div className="gm-safety-rule-top">
                      <span className={`gm-safety-badge ${rule.effect}`}>
                        {rule.effect.toUpperCase()}
                      </span>
                      <span className="gm-safety-rule-pattern gm-mono">{title}</span>
                    </div>
                    <div className="gm-safety-rule-meta">
                      Category: {CATEGORY_LABELS[rule.category]} · Scope: {scopeText}
                      {effectNote ? ` · ${effectNote}` : ""}
                    </div>
                  </div>
                  <div className="gm-safety-rule-actions">
                    <ToggleSwitch
                      checked={rule.enabled}
                      disabled={saving}
                      label={`Enable ${rule.effect} rule ${title}`}
                      onChange={(next) => handleToggleRule(rule.id, next)}
                    />
                    <button
                      type="button"
                      className="gm-ghost-btn gm-safety-del-btn"
                      disabled={saving}
                      onClick={() => handleDeleteRule(rule.id)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <form className="gm-safety-add-form" onSubmit={(e) => void handleAddRule(e)}>
          <div className="gm-safety-add-grid">
            <select
              aria-label="Rule effect"
              className="gm-input gm-safety-select"
              value={newEffect}
              disabled={saving}
              onChange={(e) => setNewEffect(e.target.value as PermissionRuleEffect)}
            >
              <option value="deny">Deny</option>
              <option value="ask">Ask</option>
              <option value="allow">Allow</option>
            </select>
            <select
              aria-label="Tool category"
              className="gm-input gm-safety-select"
              value={newCategory}
              disabled={saving}
              onChange={(e) => setNewCategory(e.target.value as PermissionToolCategory)}
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Command pattern"
              className="gm-input gm-mono gm-safety-cmd-input"
              placeholder="Command pattern (e.g. git push --force*)"
              value={newCommandPattern}
              disabled={saving}
              onChange={(e) => {
                setNewCommandPattern(e.target.value);
                if (formError) setFormError(null);
              }}
            />
            <input
              type="text"
              aria-label="Path scope"
              className="gm-input gm-mono gm-safety-path-input"
              placeholder="Path scope (optional)"
              value={newPathScope}
              disabled={saving}
              onChange={(e) => {
                setNewPathScope(e.target.value);
                if (formError) setFormError(null);
              }}
            />
            <button type="submit" className="gm-primary-btn gm-safety-add-btn" disabled={saving}>
              + Add rule
            </button>
          </div>
          {formError && <div className="gm-field-error">{formError}</div>}
        </form>
      </div>

      <h2 className="gm-section-label">Auto-review</h2>
      <div
        className={rowClass("ctrl-safety-auto-review", { col: true })}
        data-control-id="ctrl-safety-auto-review"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">Reviewer provider &amp; model</div>
          <div className="gm-setting-desc">
            Reviews request intent only (raw tool outputs stripped). Falls back to manual approval
            on error.
          </div>
        </div>

        <div className="gm-safety-review-fields">
          <select
            aria-label="Auto-review provider"
            className="gm-input"
            value={safety.autoReview.provider ?? ""}
            disabled={saving}
            onChange={(e) => handleProviderChange(e.target.value)}
          >
            <option value="">Default (current chat provider)</option>
            {CHAT_PROVIDER_IDS.map((pid) => (
              <option key={pid} value={pid}>
                {providerName(pid)}
              </option>
            ))}
          </select>
          <input
            type="text"
            aria-label="Auto-review model override"
            className="gm-input gm-mono"
            placeholder="Model override (optional)"
            value={modelDraft}
            disabled={saving}
            onChange={(e) => setModelDraft(e.target.value)}
            onBlur={commitModelOverride}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitModelOverride();
              }
            }}
          />
        </div>

        <div className="gm-safety-ws-block">
          <div className="gm-safety-ws-heading">Enabled workspaces (opt-in):</div>
          {workspaceEntries.length === 0 ? (
            <div className="gm-safety-empty">
              Add a workspace to opt it into permission auto-review.
            </div>
          ) : (
            <div className="gm-safety-ws-list">
              {workspaceEntries.map((entry) => (
                <div key={entry.cwd} className="gm-safety-ws-row">
                  <span className="gm-safety-ws-path gm-mono" title={entry.cwd}>
                    {entry.cwd}
                  </span>
                  <ToggleSwitch
                    checked={entry.enabled}
                    disabled={saving}
                    label={`Auto-review permissions in ${entry.cwd}`}
                    onChange={(next) => handleToggleWorkspace(entry.cwd, next)}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <h2 className="gm-section-label">Loop guard</h2>
      <div
        className={rowClass("ctrl-safety-loop-guard", { stackMobile: true })}
        data-control-id="ctrl-safety-loop-guard"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">Pause repeated identical failures</div>
          <div className="gm-setting-desc">
            Stop autonomous turns cleanly and notify you with one-click resume.
          </div>
        </div>
        <div className="gm-safety-loop-controls">
          <input
            type="number"
            aria-label="Consecutive failure threshold"
            className="gm-input gm-mono gm-tabular gm-safety-threshold"
            min={2}
            max={20}
            step={1}
            value={thresholdDraft}
            disabled={saving || !safety.loopGuard.enabled}
            onChange={(e) => setThresholdDraft(e.target.value)}
            onBlur={() => commitThreshold(thresholdDraft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitThreshold(thresholdDraft);
              }
            }}
          />
          <ToggleSwitch
            checked={safety.loopGuard.enabled}
            disabled={saving}
            label="Pause repeated identical failures"
            onChange={(next) => void savePatch({ loopGuard: { enabled: next } })}
          />
        </div>
      </div>
    </div>
  );
}
