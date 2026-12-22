import { useMemo, useState } from "react";
import { PROTOCOL_VERSION } from "@gomsoon/protocol";

export interface SettingItem {
  id: string;
  section: string;
  label: string;
  description: string;
}

export const INITIAL_SETTINGS_INDEX: readonly SettingItem[] = [
  {
    id: "providers.models",
    section: "Providers",
    label: "CLI model discovery",
    description: "Read available models from installed Claude Code, Codex, and Gemini CLIs.",
  },
  {
    id: "providers.import",
    section: "Sessions",
    label: "Import CLI sessions",
    description: "Scan ~/.claude, ~/.codex, and ~/.gemini for existing conversations.",
  },
  {
    id: "sidebar.sync",
    section: "Sidebar",
    label: "Synced sidebar order",
    description: "Store project order, workspace order, pins, and visibility on the daemon.",
  },
  {
    id: "remote.relay",
    section: "Remote access",
    label: "Relay and direct URL",
    description: "Pair a phone with a QR code or enter an HTTPS/WSS URL directly.",
  },
];

export function filterSettings(
  query: string,
  items: readonly SettingItem[] = INITIAL_SETTINGS_INDEX,
): SettingItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(normalized) ||
      item.section.toLowerCase().includes(normalized) ||
      item.description.toLowerCase().includes(normalized),
  );
}

export function App() {
  const [query, setQuery] = useState("");
  const matchingSettings = useMemo(() => filterSettings(query), [query]);

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "260px 1fr",
        minHeight: "100vh",
        fontFamily: "system-ui, -apple-system, sans-serif",
        backgroundColor: "#0f1115",
        color: "#e6e8ec",
      }}
    >
      <aside
        style={{
          borderRight: "1px solid #242933",
          padding: "16px",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div style={{ fontWeight: 700, fontSize: "18px" }}>Gomsoon</div>
        <div style={{ fontSize: "12px", color: "#9aa3b2" }}>
          Protocol v{PROTOCOL_VERSION}
        </div>
        <div style={{ fontSize: "13px", color: "#9aa3b2", marginTop: "8px" }}>
          Connect to a local daemon to list workspaces.
        </div>
      </aside>

      <main style={{ padding: "24px", maxWidth: "760px" }}>
        <h1 style={{ marginTop: 0, fontSize: "22px" }}>Settings</h1>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search settings..."
          style={{
            width: "100%",
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid #303746",
            backgroundColor: "#171b22",
            color: "#e6e8ec",
            fontSize: "14px",
            marginBottom: "16px",
          }}
        />
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "10px" }}>
          {matchingSettings.map((item) => (
            <li
              key={item.id}
              style={{
                padding: "12px 14px",
                borderRadius: "8px",
                border: "1px solid #242933",
                backgroundColor: "#151921",
              }}
            >
              <div style={{ fontSize: "11px", color: "#7f8ba3", textTransform: "uppercase" }}>
                {item.section}
              </div>
              <div style={{ fontWeight: 600, marginTop: "2px" }}>{item.label}</div>
              <div style={{ fontSize: "13px", color: "#aab3c2", marginTop: "4px" }}>
                {item.description}
              </div>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
