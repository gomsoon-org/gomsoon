/** Every install from the app is confirmed here, with what running a plugin means. */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { installPlugin } from "../api";
import { Dialog } from "./Dialog";

export function InstallDialog(props: {
  pluginsOn: boolean;
  /** Installed plugins that would start when plugins are turned on. */
  waiting: number;
  onClose: () => void;
  onInstalled: () => void;
  /** It failed after the dialog was closed. */
  onFailedUnseen: (message: string) => void;
}) {
  const [source, setSource] = useState("");
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!source.trim() || installing) return;
    setInstalling(true);
    setError(null);
    try {
      await installPlugin(source.trim());
      props.onInstalled();
      if (shown.current) props.onClose();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (shown.current) setError(text);
      else props.onFailedUnseen(text);
    } finally {
      if (shown.current) setInstalling(false);
    }
  };

  return (
    <Dialog labelledBy="plg-install-title" onClose={props.onClose}>
      <form className="gm-dialog-card plg-card" onSubmit={(event) => void submit(event)}>
        <h2 id="plg-install-title">Add a plugin</h2>
        <label className="plg-field">
          <span>GitHub repository or folder</span>
          <input
            className="gm-input gm-mono"
            value={source}
            placeholder="owner/repository or /path/to/folder"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            readOnly={installing}
            onChange={(event) => setSource(event.target.value)}
          />
        </label>
        <p className="plg-warning">
          A plugin runs on your Mac with your access to files, programs and the network. Installing
          also runs the setup commands it declares. Install only code you trust.
          {!props.pluginsOn &&
            (props.waiting
              ? ` This also turns plugins on, including ${props.waiting} already installed.`
              : " This also turns plugins on.")}
        </p>
        {error && (
          <p className="plg-error" role="alert">
            {error}
          </p>
        )}
        <div className="plg-actions">
          <button type="button" className="gm-ghost-btn" onClick={props.onClose}>
            {installing ? "Close" : "Cancel"}
          </button>
          <button type="submit" className="gm-primary-btn" disabled={!source.trim() || installing}>
            {installing ? "Installing…" : "Install"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
