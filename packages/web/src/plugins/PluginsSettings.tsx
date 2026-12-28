/** Settings → Plugins: the switch over all plugins, the installed list, and adding one. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginList, PluginSummary } from "@gomsoon/protocol";
import { actOnPlugin, fetchPlugins, setPluginsEnabled } from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { sourceText, statusBadge } from "./format";
import { InstallDialog } from "./InstallDialog";
import { Marketplace } from "./Marketplace";
import { PluginDetail } from "./PluginDetail";
import { PluginSettingsScreen } from "./app/surfaces";
import { usePlugins } from "./app/instance";
import "./plugins.css";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const CogIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1.11 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z" />
  </svg>
);

export function PluginRows(props: {
  plugins: readonly PluginSummary[];
  pending: string | null;
  onOpen: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
  /** Plugins that have a settings screen on this device. */
  configurable?: ReadonlySet<string>;
  onSettings?: (id: string) => void;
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
            {props.configurable?.has(plugin.id) && (
              <button
                type="button"
                className="gm-ghost-btn plg-cog"
                aria-label={`Settings of ${plugin.name}`}
                title="Settings"
                onClick={() => props.onSettings?.(plugin.id)}
              >
                <CogIcon />
              </button>
            )}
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
  jumpTarget,
  onMobileBack,
}: {
  /** `plugin:<id>` opens that plugin's settings. */
  jumpTarget?: { controlId: string | null; nonce: number } | null;
  /** Goes up whenever the daemon says plugins changed. */
  revision: number;
  rowClass: (controlId: string) => string;
  onMobileBack?: () => void;
}) {
  const [market, setMarket] = useState(!jumpTarget?.controlId);
  const [link, setLink] = useState<{ id: string } | null>(null);
  const [list, setList] = useState<PluginList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const { loaded } = usePlugins();
  const configurable = new Set(loaded.filter((plugin) => plugin.settings.length > 0).map((plugin) => plugin.id));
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

  useEffect(() => {
    const control = jumpTarget?.controlId;
    if (!control) return;
    setMarket(false);
    setLink(null);
    setOpenId(control.startsWith("plugin:") ? control.slice("plugin:".length) : null);
    setSettingsId(null);
  }, [jumpTarget?.nonce, jumpTarget?.controlId]);

  useEffect(() => {
    const host = window as Window & { __gomsoonMarketPlugin?: string };
    const receive = (id: unknown) => {
      if (typeof id !== "string" || !id) return;
      delete host.__gomsoonMarketPlugin;
      setAdding(false);
      setOpenId(null);
      setSettingsId(null);
      setMarket(true);
      setLink({ id });
    };
    const onLink = (event: Event) => receive((event as CustomEvent).detail);
    window.addEventListener("gomsoon-market-plugin", onLink);
    receive(host.__gomsoonMarketPlugin);
    return () => window.removeEventListener("gomsoon-market-plugin", onLink);
  }, []);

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

  const navigation = (
    <header className="plg-nav">
      <h1>
        <button type="button" className="plg-nav-back" aria-label="Back to settings" onClick={onMobileBack}>
          ‹ Plugins
        </button>
        <span>Plugins</span>
      </h1>
      <button type="button" aria-pressed={market} onClick={() => {
        setOpenId(null);
        setSettingsId(null);
        setMarket(true);
      }}>Marketplace</button>
      <button type="button" aria-pressed={!market} onClick={() => {
        setOpenId(null);
        setSettingsId(null);
        setLink(null);
        setMarket(false);
      }}>Installed</button>
    </header>
  );

  return (
    <div className="gm-setting-stack plg-page">
      {!market && navigation}
      {error && (
        <div className="gm-banner error" role="alert">
          <span className="plg-wrap">{error}</span>
          <button type="button" className="gm-ghost-btn gm-small-btn" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {market ? (
        <Marketplace
          navigation={navigation}
          list={list}
          link={link}
          onManage={id => {
            setLink(null);
            setMarket(false);
            setOpenId(id);
          }}
          onInstalled={load}
          onFailedUnseen={setError}
        />
      ) : settingsId && configurable.has(settingsId) ? (
        <PluginSettingsScreen pluginId={settingsId} onBack={() => setSettingsId(null)} />
      ) : open ? (
        <PluginDetail
          key={open.id}
          plugin={open}
          pluginsOn={list!.enabled}
          agentToolsOn={list!.agentTools}
          revision={revision}
          pending={pending === open.id}
          onBack={() => setOpenId(null)}
          onSettings={configurable.has(open.id) ? () => setSettingsId(open.id) : undefined}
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
              configurable={configurable}
              onSettings={setSettingsId}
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
