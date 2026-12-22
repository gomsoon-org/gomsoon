import { describe, expect, it } from "vitest";
import { INITIAL_SETTINGS_INDEX, filterSettings } from "./App";

describe("@gomsoon/web settings search", () => {
  it("filters settings across all five domains via the canonical search engine", () => {
    const relayHits = filterSettings("relay");
    expect(relayHits[0]?.id).toBe("remote.relayUrl");

    const claudeHits = filterSettings("claude");
    expect(claudeHits.map((i) => i.id)).toContain("providers.claude.enabled");
    expect(claudeHits.map((i) => i.id)).toContain("providers.claude.env");

    const sidebarHits = filterSettings("compact");
    expect(sidebarHits[0]?.id).toBe("sidebar.compactMode");

    const daemonHits = filterSettings("port");
    expect(daemonHits[0]?.id).toBe("daemon.port");

    const profileHits = filterSettings("agent profile");
    expect(profileHits.map((i) => i.id)).toContain("profiles.list");

    expect(filterSettings("")).toHaveLength(INITIAL_SETTINGS_INDEX.length);
  });
});
