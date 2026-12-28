import { useCallback, useEffect, useRef, useState } from "react";
import type { CliUpdates } from "@gomsoon/protocol";
import { fetchCliUpdates, getActiveRemoteHost, updateCli } from "../api";
import { RefreshIcon } from "./icons";
import "./cli-updates.css";

type Item = CliUpdates["items"][number];
type Action = Item | "check" | "refresh";
type Props = { hostId: string | null; hostName: string };

const labels = {
  current: "Up to date",
  missing: "Not installed",
  unsupported: "Manual updates only",
  error: "Check failed",
  updating: "Updating…",
  updated: "Updated",
  failed: "Update failed",
  available: "",
};

function isPending(item: Item) {
  return item.status === "available" || item.status === "updating" || item.status === "failed";
}

function checkedAt(value: string) {
  const minutes = Math.floor((Date.now() - Date.parse(value)) / 60_000);
  if (minutes < 1) return "Checked just now";
  if (minutes < 60) return `Checked ${minutes} min ago`;
  return `Checked ${new Date(value).toLocaleString()}`;
}

export function CliUpdatesSection({ hostId, hostName }: Props) {
  const [data, setData] = useState<CliUpdates | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const inFlight = useRef(false);

  const run = useCallback(
    async (action: Action) => {
      const sameHost = () => (getActiveRemoteHost()?.deviceId ?? null) === hostId;
      if (inFlight.current || !sameHost()) return;
      inFlight.current = true;
      setBusy(action);
      try {
        const result =
          typeof action === "string"
            ? await fetchCliUpdates(action === "refresh")
            : await updateCli(action.provider, action.latest!);
        if (!sameHost()) return;
        setData(result);
        setError(null);
      } catch {
        if (!sameHost()) return;
        setError(
          typeof action === "string"
            ? "Could not check CLI versions. Check again to retry."
            : `Could not verify the ${action.name} update. Check again before retrying.`,
        );
      } finally {
        inFlight.current = false;
        setBusy(null);
      }
    },
    [hostId],
  );

  useEffect(() => {
    void run("check");
  }, [run]);

  const updating = data?.items.some((item) => item.status === "updating");
  useEffect(() => {
    if (busy !== null) return;
    const timer = window.setInterval(() => void run("check"), updating ? 2_000 : 60_000);
    return () => window.clearInterval(timer);
  }, [busy, updating, run]);

  const items = data?.items ?? [];
  const pending = items.filter(isPending);
  const others = items.filter((item) => !isPending(item));
  const visible = expanded
    ? [...pending, ...others]
    : [...pending, ...others.filter((item) => item.status === "updated" || item.status === "error")];

  return (
    <section className="gm-cli-updates" aria-label="CLI updates">
      <div className="gm-cli-update-head">
        <div>
          <div className="gm-setting-label">Available updates</div>
          <div className="gm-setting-desc">
            {hostName}
            {data?.checkedAt && ` · ${checkedAt(data.checkedAt)}`}
          </div>
        </div>
        <button
          type="button"
          className="gm-ghost-btn"
          disabled={busy !== null}
          onClick={() => void run("refresh")}
        >
          <RefreshIcon size={13} />
          {busy === "refresh" || (!data && busy === "check") ? "Checking…" : "Check again"}
        </button>
      </div>
      {error && (
        <div className="gm-field-error" role="alert">
          {error}
        </div>
      )}
      <div aria-live="polite">
        {data && !error && !visible.length && (
          <div className="gm-setting-desc">No CLI updates available.</div>
        )}
        {visible.map((item) => {
          const { provider, name, status, installed, latest, message } = item;
          const action = status === "failed" ? "Retry" : "Update";
          const installing = busy === item || status === "updating";
          return (
            <div key={provider} className="gm-cli-update-row">
              <div>
                <div className="gm-setting-label">{name}</div>
                {installed && (
                  <div className="gm-cli-version gm-mono">
                    {installed}
                    {latest && latest !== installed && <span> → {latest}</span>}
                  </div>
                )}
                {message && <div className="gm-setting-desc">{message}</div>}
              </div>
              {!installing && latest && (status === "available" || status === "failed") ? (
                <button
                  type="button"
                  className="gm-primary-btn"
                  aria-label={`${action} ${name}`}
                  disabled={busy !== null || !!error || updating}
                  onClick={() => void run(item)}
                >
                  {action}
                </button>
              ) : (
                <span className="gm-setting-desc">{installing ? labels.updating : labels[status]}</span>
              )}
            </div>
          );
        })}
      </div>
      {pending.length > 0 && (
        <div className="gm-setting-desc">Running agents keep their current version.</div>
      )}
      {data && (expanded || items.length > visible.length) && (
        <button
          type="button"
          className="gm-cli-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show fewer versions ↑" : "View all CLI versions →"}
        </button>
      )}
    </section>
  );
}
