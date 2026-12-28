import { useEffect, useState } from "react";
import { AGENT_CATALOG, type CatalogStatus } from "@gomsoon/protocol";
import { fetchAgentCatalog, getActiveRemoteHost, updateAgentCatalog } from "../api";
import { ToggleSwitch } from "./ToggleSwitch";
import "./agent-catalog.css";

type Entry = (typeof AGENT_CATALOG)[number];
type Props = { hostId: string | null; hostName: string; onChanged: () => void };

function installation(entry: Entry, status?: CatalogStatus) {
  if (entry.kind === "builtin") return "Built into Gomsoon";
  if (status?.builtin && status.available) return "Registered separately";
  if (status && !status.enabled) return "Disabled";
  if (!status && entry.kind !== "standalone") return "Add may download and run immediately";
  if (entry.kind !== "standalone" && status?.available) return "Runner detected";
  if (status?.available) return "CLI detected";
  const guide = entry.kind === "npx" ? "https://nodejs.org/en/download"
    : entry.kind === "uvx" ? "https://docs.astral.sh/uv/getting-started/installation/"
    : entry.installLink;
  const tool = entry.kind === "standalone" ? entry.title.replace(/ CLI$/, "") + " CLI" : entry.kind;
  return (
    <>
      Install {tool} on this Mac{" "}
      <a href={guide} target="_blank" rel="noreferrer">Guide ↗</a>
      {!status && " · Add may run it immediately"}
    </>
  );
}

export function AgentCatalogPanel({ hostId, hostName, onChanged }: Props) {
  const [query, setQuery] = useState("");
  const [agents, setAgents] = useState<CatalogStatus[] | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const sameHost = () => (getActiveRemoteHost()?.deviceId ?? null) === hostId;

  useEffect(() => {
    let current = true;
    fetchAgentCatalog().then(
      (result) => {
        if (current) setAgents(result);
      },
      () => {
        if (current) setError("Could not check this Mac. You can still search the catalog.");
      },
    ).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [hostId]);

  async function run(action: () => Promise<CatalogStatus[]>, refreshProviders = true) {
    if (busy || !sameHost()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (!sameHost()) return;
      setAgents(result);
      if (refreshProviders) onChanged();
    } catch (err) {
      if (!sameHost()) return;
      // A failed response can follow a successful write. Reload before offering another change.
      setError((err as { status?: number })?.status === 409
        ? "This agent is already registered. Retry to refresh its status."
        : "Could not verify the agent status. Retry to check this Mac.");
    } finally {
      setBusy(false);
    }
  }

  const statuses = new Map(agents?.map((agent) => [agent.id, agent]));
  const search = query.trim().toLowerCase();
  const groups: Record<string, Entry[]> = {
    "Already added": [],
    "No manual install": [],
    "Install on this Mac": [],
  };
  for (const entry of AGENT_CATALOG) {
    if (!entry.title.toLowerCase().includes(search) && !entry.id.includes(search)) continue;
    const group = statuses.has(entry.id) || entry.kind === "builtin" ? "Already added"
      : entry.kind === "standalone" ? "Install on this Mac" : "No manual install";
    groups[group]!.push(entry);
  }
  const disabled = busy || !!error || !agents;

  return (
    <div className="agent-catalog">
      <div className="catalog-heading">
        <h2>Agent catalog</h2>
        <span>{hostName}</span>
      </div>
      <input
        className="gm-input"
        type="search"
        aria-label="Search agents"
        placeholder={`Search ${AGENT_CATALOG.length} agents`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {busy && <p role="status">Checking this Mac…</p>}
      {error && (
        <div className="gm-banner error" role="alert">
          {error}
          <button type="button" className="gm-ghost-btn" onClick={() => void run(fetchAgentCatalog, false)} aria-label="Retry">
            Retry
          </button>
        </div>
      )}
      {Object.values(groups).every((entries) => !entries.length) && <p role="status">No matching agents.</p>}
      {Object.entries(groups).map(([label, entries]) => entries.length > 0 && (
        <section key={label}>
          <h3>{label} · {entries.length}</h3>
          {entries.map((entry) => {
            const { id, title } = entry;
            const status = statuses.get(id);
            return (
              <div className="catalog-row" key={id}>
                <div>
                  <strong>{title}</strong>
                  <div>{installation(entry, status)}</div>
                </div>
                {entry.kind === "builtin" || status?.builtin ? (
                  <span>✓ Added</span>
                ) : !status ? (
                  <button
                    type="button" className="gm-ghost-btn" aria-label={`Add ${title}`}
                    disabled={disabled} onClick={() => void run(() => updateAgentCatalog(id))}
                  >
                    + Add
                  </button>
                ) : (
                  <div className="catalog-actions">
                    {status.enabled && !status.available && (
                      <button
                        type="button" className="gm-ghost-btn" aria-label={`Check again for ${title}`}
                        disabled={disabled} onClick={() => void run(fetchAgentCatalog)}
                      >
                        Check again
                      </button>
                    )}
                    <ToggleSwitch
                      label={`Enable ${title}`}
                      checked={status.enabled}
                      disabled={disabled}
                      onChange={(enabled) => {
                        if (enabled || window.confirm(`Disable ${title}? It stops immediately, including any reply in progress.`)) {
                          void run(() => updateAgentCatalog(id, enabled));
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
