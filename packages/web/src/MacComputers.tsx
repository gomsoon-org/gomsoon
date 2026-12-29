import { useEffect, useState, type ReactNode } from "react";
import {
  activeComputer,
  desktopMac,
  forgetComputer,
  localKey,
  openComputer,
  preferredComputer,
  setPreferredComputer,
} from "./mac-hosts";
import { paused, pauseComputer, useComputers } from "./mac-monitor";
import "./mac-computers.css";

export function MacTabs() {
  const machines = useComputers();
  if (machines.length < 2) return null;
  return (
    <nav className="mac-tabs" aria-label="Computers">
      {machines.map((m) => (
        <button
          type="button"
          key={m.key}
          aria-pressed={m.key === activeComputer}
          disabled={paused(m.key)}
          ref={(node) => {
            if (node && m.key === activeComputer)
              node.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          }}
          title={m.name + " · " + (m.online ? "Online" : "Offline")}
          onClick={() => {
            if (m.key !== activeComputer) openComputer(m.key);
          }}
        >
          <span>{m.name}</span>
          {!m.online && <small>Offline</small>}
          {m.approvals > 0 && <b aria-label={m.approvals + " pending approvals"}>{m.approvals}</b>}
        </button>
      ))}
    </nav>
  );
}

export function MacSelect({
  value,
  onChange,
  preference = false,
  disabled = false,
}: {
  value: string;
  onChange: (next: string) => void;
  preference?: boolean;
  disabled?: boolean;
}) {
  const machines = useComputers();
  return (
    <select
      className="gm-input"
      aria-label={preference ? "New projects" : "Computer"}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="" disabled={!preference}>
        {preference ? "Ask every time" : "Choose a Mac"}
      </option>
      {machines.map((m) => (
        <option key={m.key} value={m.key} disabled={!preference && !m.online}>
          {m.name}
          {!m.online ? " (offline)" : ""}
        </option>
      ))}
    </select>
  );
}

export function MacComputers({
  children,
  onPair,
  reveal,
}: {
  children: ReactNode;
  reveal?: string | null;
  onPair: (link: string) => void;
}) {
  const machines = useComputers();
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState("");
  const [manage, setManage] = useState("");
  const [preferred, setPreferred] = useState(preferredComputer);
  const [sharing, setSharing] = useState(!!reveal);
  useEffect(() => {
    if (reveal) setSharing(true);
  }, [reveal]);
  if (!desktopMac) return children;
  return (
    <div className="gm-setting-stack">
      <section className="gm-setting-row col mac-settings">
        {adding ? (
          <>
            <strong>Add Mac</strong>
            <div className="gm-setting-desc">
              On the other Mac, open Settings → Remote access → Share this Mac and choose Copy link. Keep this
              one-time link private.
            </div>
            <input
              className="gm-input"
              type="password"
              autoComplete="off"
              placeholder="Paste pairing link"
              aria-label="Pairing link"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
            <div className="gm-remote-actions">
              <button
                className="gm-ghost-btn"
                onClick={() => {
                  setAdding(false);
                  setLink("");
                }}
              >
                Cancel
              </button>
              <button
                className="gm-primary-btn"
                disabled={!link.trim()}
                onClick={() => {
                  onPair(link.trim());
                  setLink("");
                }}
              >
                Review connection
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="gm-remote-head">
              <strong>Computers</strong>
              <button className="gm-primary-btn" onClick={() => setAdding(true)}>
                + Add Mac
              </button>
            </div>
            {machines.map((m) => (
              <div key={m.key}>
                <div className="mac-line">
                  <span className={"gm-remote-badge " + (m.online ? "ok" : "idle")}>
                    <span className="gm-remote-dot" />
                    {m.key === localKey ? "This Mac" : m.online ? "Online" : "Offline"}
                  </span>
                  <b>{m.key === localKey ? "Local computer" : m.name}</b>
                  {m.key !== localKey && (
                    <button
                      className="gm-ghost-btn"
                      aria-expanded={manage === m.key}
                      onClick={() => setManage(manage === m.key ? "" : m.key)}
                    >
                      Manage
                    </button>
                  )}
                </div>
                {manage === m.key && (
                  <div>
                    <p className="gm-setting-desc">Fingerprint · {m.key}</p>
                    <div className="gm-remote-actions">
                      <button className="gm-ghost-btn" onClick={() => pauseComputer(m.key, !paused(m.key))}>
                        {paused(m.key) ? "Connect" : "Disconnect"}
                      </button>
                      <button
                        className="gm-danger-btn"
                        onClick={() => {
                          if (
                            !window.confirm(
                              "Forget " +
                                m.name +
                                " on this Mac? You will need a new pairing link to reconnect. To revoke access, remove this device on the other Mac."
                            )
                          )
                            return;
                          forgetComputer(m.key);
                          window.location.reload();
                        }}
                      >
                        Forget Mac
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
            <div className="mac-line">
              <div>
                <div className="gm-setting-label">New projects</div>
                <div className="gm-setting-desc">Choose where new projects open.</div>
              </div>
              <MacSelect
                preference
                value={preferred ?? ""}
                onChange={(v) => {
                  setPreferredComputer(v);
                  setPreferred(v);
                }}
              />
            </div>
          </>
        )}
      </section>
      {activeComputer === localKey ? (
        <details
          className="gm-setting-row col"
          open={sharing}
          onToggle={(e) => setSharing(e.currentTarget.open)}
        >
          <summary>Share this Mac</summary>
          {sharing && children}
        </details>
      ) : (
        <button className="gm-ghost-btn" onClick={() => openComputer(localKey, { settings: true })}>
          Share this Mac → Switch to this Mac
        </button>
      )}
    </div>
  );
}
