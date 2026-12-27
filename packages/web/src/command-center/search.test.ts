import { describe, expect, it } from "vitest";
import { buildCommandCenterSections } from "./search";

describe("Command Center search (Cmd/Ctrl+K)", () => {
  const sampleSessions = [
    {
      id: "sess-1",
      title: "Fix sidebar drag ordering",
      workspaceName: "gomsoon",
      provider: "claude" as const,
      updatedAt: "2026-12-22T10:00:00.000Z",
    },
    {
      id: "sess-2",
      title: "Configure relay server",
      workspaceName: "infra",
      provider: "codex" as const,
      updatedAt: "2026-12-22T09:00:00.000Z",
    },
  ];

  it("shows Actions and recent Sessions on empty query, hiding Settings until user types", () => {
    const sections = buildCommandCenterSections({
      query: "",
      sessions: sampleSessions,
    });
    expect(sections.map((s) => s.id)).toEqual(["actions", "sessions"]);
    expect(sections.find((s) => s.id === "settings")).toBeUndefined();
  });

  it("surfaces matching Settings in a separate Settings section when querying", () => {
    const sections = buildCommandCenterSections({
      query: "relay",
      sessions: sampleSessions,
    });
    expect(sections.map((s) => s.id)).toEqual(["sessions", "settings"]);
    const settingsSection = sections.find((s) => s.id === "settings")!;
    expect(settingsSection.title).toBe("Settings");
    expect(settingsSection.items[0]?.kind).toBe("setting");
    if (settingsSection.items[0]?.kind === "setting") {
      expect(settingsSection.items[0].item.controlId).toBe("ctrl-remote-relay");
    }
  });

  it("returns only matching Settings section when no action or session matches", () => {
    const sections = buildCommandCenterSections({
      query: "compact sidebar",
      sessions: sampleSessions,
    });
    expect(sections.map((s) => s.id)).toEqual(["settings"]);
    const first = sections[0]!.items[0]!;
    expect(first.kind).toBe("setting");
    if (first.kind === "setting") {
      expect(first.item.controlId).toBe("ctrl-sidebar-compact");
    }
  });
});

import { unifiedResults, withFilter } from "./unified";
it("keeps quoted filters in sync and prefers active sessions on ties",()=>{
  const query=withFilter('project:old "alerts"','project','New app');
  expect(query).toBe('"alerts" project:"New app"');
  const chat={title:"Alerts",provider:"codex" as const,workspaceName:"New app",updatedAt:"2026-01-01"};
  const rows=unifiedResults({query,sessions:[{...chat,id:"1",archived:true},{...chat,id:"2"}]},[],"sessions","relevance","");
  expect(rows[0]?.items[0]?.id).toBe("session:2");
});
