/** Settings → Plugins: the switch over all plugins, the installed list, and adding one. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginList, PluginSummary } from "@gomsoon/protocol";
import { actOnPlugin, fetchPlugins, setPluginsEnabled } from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { sourceText, statusBadge } from "./format";
import { InstallDialog } from "./InstallDialog";
import { PluginDetail } from "./PluginDetail";
import "./plugins.css";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function PluginRows(props: {
  plugins: readonly PluginSummary[];
  pending: string | null;
  onOpen: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
}) {
  return (
    <ul className="plg-list">
      {props.plugins.map((plugin) => {
        const badge = statusBadge(plugin.status);
        return (
          <li key={plugin.id} className="plg-row" data-plugin={plugin.id}>
            <button type="button" className="plg-row-open" onClick={() => props.onOpen(plugin.id)}>
              <span className="plg-row-head">
                <span className="gm-setting-label">{plugin.name}</span>
                {badge && <span className={`gm-pill ${badge.kind}`}>{badge.text}</span>}
              </span>
              {plugin.description && <span className="gm-setting-desc">{plugin.description}</span>}
              {plugin.error ? (
                <span className="plg-error">{plugin.error}</span>
              ) : (
                <span className="plg-meta">{sourceText(plugin)}</span>
              )}
            </button>
            <ToggleSwitch
              label={`Run ${plugin.name}`}
              checked={plugin.enabled}
              disabled={props.pending === plugin.id}
              onChange={(next) => props.onToggle(plugin.id, next)}
            />
          </li>
        );
      })}
    </ul>
  );
}

export function PluginsSettings({
  revision,
  rowClass,
}: {
  /** Goes up whenever the daemon says plugins changed. */
  revision: number;
  rowClass: (controlId: string) => string;
}) {
  const [list, setList] = useState<PluginList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await fetchPlugins();
      // An older answer must not replace a newer one.
      if (request === latest.current) setList(next);
    } catch (err) {
      if (request === latest.current) setError(message(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, revision]);

  const run = async (id: string, work: () => Promise<unknown>) => {
    setPending(id);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(message(err));
    } finally {
      setPending(null);
      await load();
    }
  };

  const open = list?.plugins.find((plugin) => plugin.id === openId);
  const toggle = (id: string, enabled: boolean) =>
    void run(id, () => actOnPlugin(id, enabled ? "enable" : "disable"));

  return (
    <div className="gm-setting-stack">
      {error && (
        <div className="gm-banner error" role="alert">
          <span className="plg-wrap">{error}</span>
          <button type="button" className="gm-ghost-btn gm-small-btn" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {open ? (
        <PluginDetail
          key={open.id}
          plugin={open}
          pluginsOn={list!.enabled}
          agentToolsOn={list!.agentTools}
          revision={revision}
          pending={pending === open.id}
          onBack={() => setOpenId(null)}
          onToggle={(enabled) => toggle(open.id, enabled)}
          onRun={(work) => void run(open.id, work)}
        />
      ) : (
        <>
          <div
            className={rowClass("ctrl-plugins-enabled")}
            data-control-id="ctrl-plugins-enabled"
            tabIndex={-1}
          >
            <div>
              <div className="gm-setting-label">Run plugins</div>
              <div className="gm-setting-desc">
                A plugin is a program that runs on your Mac with full access to it. Turning this off
                stops every plugin.
              </div>
            </div>
            <ToggleSwitch
              label="Run plugins"
              checked={list?.enabled ?? false}
              disabled={!list || pending === "*"}
              onChange={(next) => void run("*", () => setPluginsEnabled(next))}
            />
          </div>
          <div
            className={rowClass("ctrl-plugins-add")}
            data-control-id="ctrl-plugins-add"
            tabIndex={-1}
          >
            <div>
              <div className="gm-setting-label">Add a plugin</div>
              <div className="gm-setting-desc">From a GitHub repository or a folder on your Mac.</div>
            </div>
            <button
              type="button"
              className="gm-primary-btn plg-add"
              disabled={!list}
              onClick={() => setAdding(true)}
            >
              Add plugin
            </button>
          </div>
          <h2 className="gm-section-label">Installed</h2>
          {list && list.plugins.length === 0 && (
            <p className="gm-setting-desc">No plugins installed.</p>
          )}
          {list && list.plugins.length > 0 && (
            <PluginRows
              plugins={list.plugins}
              pending={pending}
              onOpen={setOpenId}
              onToggle={toggle}
            />
          )}
        </>
      )}
      {adding && list && (
        <InstallDialog
          pluginsOn={list.enabled}
          waiting={list.plugins.filter((plugin) => plugin.enabled).length}
          onClose={() => setAdding(false)}
          onInstalled={() => void load()}
          onFailedUnseen={setError}
        />
      )}
    </div>
  );
}
