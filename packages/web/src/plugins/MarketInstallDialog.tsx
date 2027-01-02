import { useEffect, useRef, useState } from "react";
import type { MarketEntry, PluginList } from "@gomsoon/protocol";
import { getActiveRemoteHost, installMarketplacePlugin, isNativeMobileRuntime } from "../api";
import { ToggleSwitch } from "../settings/ToggleSwitch";
import { Dialog } from "./Dialog";
import { PermissionList } from "./PermissionList";
import { shortCommit } from "./format";

// Keep argument boundaries visible even for whitespace, quotes and control characters.
const commandText = (args: string[]) => args.map(arg =>
  /^[a-zA-Z0-9_./:@=+-]+$/.test(arg) ? arg : JSON.stringify(arg),
).join(" ");

export function MarketInstallDialog(props: {
  entry: MarketEntry;
  list: PluginList;
  onClose: () => void;
  onInstalled: () => void;
  onFailedUnseen: (message: string) => void;
}) {
  const { entry, list } = props;
  const [target] = useState(getActiveRemoteHost);
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = list.plugins.filter(plugin => plugin.enabled).length;
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);

  const install = async () => {
    if (installing) return;
    if (target?.deviceId !== getActiveRemoteHost()?.deviceId) {
      setError("The connected Mac changed. Close this dialog and check the new Mac before installing.");
      return;
    }
    if (!target && isNativeMobileRuntime()) {
      setError("Pair with a Mac first.");
      return;
    }
    setInstalling(true);
    setError(null);
    try {
      await installMarketplacePlugin(entry.id, entry.commit, autoUpdate);
      props.onInstalled();
      if (shown.current) props.onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (shown.current) setError(message);
      else props.onFailedUnseen(message);
    } finally {
      if (shown.current) setInstalling(false);
    }
  };

  return (
    <Dialog labelledBy="market-install-title" describedBy="market-warning" onClose={props.onClose}>
      <div className="gm-dialog-card plg-card market-install">
        <h2 id="market-install-title">Install {entry.name} on {target?.hostName ?? "this Mac"}?</h2>
        <div className="plg-wrap">
          {entry.repository}{entry.path && "/" + entry.path} · v{entry.version} · <code>{shortCommit(entry.commit)}</code>
        </div>
        {entry.permissions && entry.permissions.length > 0 && (
          <div className="market-permissions">
            <span className="market-perm-heading">Declared permissions</span>
            <PermissionList permissions={entry.permissions} />
          </div>
        )}
        <p id="market-warning">
          This plugin can access your files, run programs and use the network with your Mac permissions.
          Only install code you trust.
          {!list.enabled && (waiting
            ? ` This also turns plugins on, including ${waiting} already installed.`
            : " This also turns plugins on.")}
        </p>
        <div className="market-commands">
          <span>{entry.build.length === 1 ? "Setup command" : "Setup commands"}</span>
          {entry.build.length === 0 ? "None" : (
            <code>{entry.build.map(commandText).join("\n")}</code>
          )}
        </div>
        <div className="market-auto">
          Auto-update this plugin
          <ToggleSwitch
            label="Auto-update this plugin"
            checked={autoUpdate}
            disabled={installing}
            onChange={setAutoUpdate}
          />
        </div>
        {autoUpdate && (
          <div className="gm-setting-desc">
            New marketplace versions can run setup commands automatically on your Mac.
          </div>
        )}
        {error && <p className="plg-error" role="alert">{error}</p>}
        <div className="plg-actions">
          <button type="button" className="gm-ghost-btn" autoFocus onClick={props.onClose}>
            {installing ? "Close" : "Cancel"}
          </button>
          <button type="button" className="gm-primary-btn market-primary" disabled={installing}
            onClick={() => void install()}>
            {installing ? "Installing…" : "Install on Mac"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
