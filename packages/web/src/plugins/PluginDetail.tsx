/** One plugin: where it came from, its tools, updating, removing and what it printed. */
import { useCallback, useEffect, useState } from "react";
import type { PluginLogEntry, PluginSummary, PluginUpdateCheck } from "@gomsoon/protocol";
import {
  actOnPlugin,
  applyPluginUpdate,
  checkPluginUpdate,
  fetchPluginLogs,
  removePlugin,
} from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { Dialog } from "./Dialog";
import { shortCommit, sourceText, statusBadge } from "./format";

export function PluginFacts({ plugin, agentToolsOn = true }: { plugin: PluginSummary; agentToolsOn?: boolean }) {
  const facts: Array<[string, string]> = [
    [plugin.source.kind === "folder" ? "Folder" : "GitHub", sourceText({ ...plugin, revision: null, version: null })],
  ];
  if (plugin.revision) {
    const { commit, subject, committedAt } = plugin.revision;
    facts.push(["Commit", `${shortCommit(commit)} ${subject} (${committedAt.slice(0, 10)})`]);
  }
  if (plugin.version) facts.push(["Version", plugin.version]);
  if (plugin.requirement) facts.push(["Needs Gomsoon", plugin.requirement]);
  const unused = plugin.tools.length && !agentToolsOn ? " (not offered: Agent tools is off)" : "";
  facts.push(["Tools for agents", (plugin.tools.join(", ") || "None") + unused]);
  return (
    <dl className="plg-facts">
      {facts.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function UpdateProposal(props: {
  check: PluginUpdateCheck;
  disabled: boolean;
  onApply: (commit: string) => void;
}) {
  const { current, latest } = props.check;
  if (!latest) return <p className="gm-setting-desc">This is the latest commit.</p>;
  return (
    <div className="plg-update">
      <p className="gm-setting-desc">
        Installed: <code>{shortCommit(current.commit)}</code> {current.subject}
      </p>
      <p className="gm-setting-desc">
        Latest: <code>{shortCommit(latest.commit)}</code> {latest.subject} (
        {latest.committedAt.slice(0, 10)})
      </p>
      <button
        type="button"
        className="gm-primary-btn"
        disabled={props.disabled}
        onClick={() => props.onApply(latest.commit)}
      >
        Update to {shortCommit(latest.commit)}
      </button>
    </div>
  );
}

export function PluginDetail(props: {
  plugin: PluginSummary;
  pluginsOn: boolean;
  agentToolsOn: boolean;
  revision: number;
  pending: boolean;
  onBack: () => void;
  onToggle: (enabled: boolean) => void;
  onRun: (work: () => Promise<unknown>) => void;
}) {
  const { plugin, pending, revision } = props;
  const [check, setCheck] = useState<PluginUpdateCheck | null>(null);
  const [removing, setRemoving] = useState(false);
  const [log, setLog] = useState<PluginLogEntry[] | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const badge = statusBadge(plugin.status);

  const loadLog = useCallback(() => {
    void fetchPluginLogs(plugin.id).then(
      (entries) => {
        setLog(entries);
        setLogError(null);
      },
      (error: unknown) => setLogError(error instanceof Error ? error.message : String(error)),
    );
  }, [plugin.id]);
  useEffect(loadLog, [loadLog, revision]);
  // A proposal made for another installed commit no longer stands.
  useEffect(() => setCheck(null), [plugin.revision?.commit]);

  return (
    <>
      {/* Focused so that the keyboard stays with what was opened. */}
      <button type="button" className="gm-ghost-btn plg-back" onClick={props.onBack} autoFocus>
        ← All plugins
      </button>
      <div className="gm-setting-row">
        <div>
          <span className="plg-row-head">
            <span className="gm-setting-label">{plugin.name}</span>
            {badge && <span className={`gm-pill ${badge.kind}`}>{badge.text}</span>}
          </span>
          {plugin.description && <div className="gm-setting-desc">{plugin.description}</div>}
        </div>
        <ToggleSwitch
          label={`Run ${plugin.name}`}
          checked={plugin.enabled}
          disabled={pending}
          onChange={props.onToggle}
        />
      </div>
      {plugin.error && (
        <div className="gm-banner error" role="alert">
          <span className="plg-wrap">{plugin.error}</span>
        </div>
      )}
      <PluginFacts plugin={plugin} agentToolsOn={props.agentToolsOn} />
      <div className="plg-actions">
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={pending || !plugin.enabled || !props.pluginsOn}
          onClick={() => props.onRun(() => actOnPlugin(plugin.id, "reload"))}
        >
          Reload
        </button>
        {plugin.source.kind === "github" && (
          <button
            type="button"
            className="gm-ghost-btn"
            disabled={pending}
            onClick={() =>
              props.onRun(async () => setCheck(await checkPluginUpdate(plugin.id)))
            }
          >
            Check for updates
          </button>
        )}
        <button
          type="button"
          className="gm-danger-btn"
          disabled={pending}
          onClick={() => setRemoving(true)}
        >
          Remove
        </button>
      </div>
      {check && (
        <UpdateProposal
          check={check}
          disabled={pending}
          onApply={(commit) => props.onRun(() => applyPluginUpdate(plugin.id, commit))}
        />
      )}
      <div className="plg-log-head">
        <h2 className="gm-section-label">Log</h2>
        <button type="button" className="gm-ghost-btn gm-small-btn" onClick={loadLog}>
          Refresh
        </button>
      </div>
      {logError ? (
        <p className="gm-setting-desc">Could not load the log: {logError}</p>
      ) : log && log.length > 0 ? (
        <pre className="plg-log" tabIndex={0} aria-label="Plugin log">
          {log.map((entry) => `${new Date(entry.at).toLocaleTimeString([], { hour12: false })} ${entry.stream}  ${entry.text}`).join("\n")}
        </pre>
      ) : (
        <p className="gm-setting-desc">Nothing printed since Gomsoon started.</p>
      )}
      {removing && (
        <Dialog labelledBy="plg-remove-title" onClose={() => setRemoving(false)}>
          <div className="gm-dialog-card plg-card">
            <h2 id="plg-remove-title">Remove {plugin.name}?</h2>
            <p className="gm-setting-desc">
              Its tools and background work stop, and its saved settings and data are deleted.
              {plugin.source.kind === "folder" && " The folder itself stays."}
            </p>
            <div className="plg-actions">
              <button type="button" className="gm-ghost-btn" onClick={() => setRemoving(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="gm-danger-btn"
                onClick={() => {
                  setRemoving(false);
                  props.onRun(async () => {
                    await removePlugin(plugin.id);
                    props.onBack();
                  });
                }}
              >
                Remove
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
