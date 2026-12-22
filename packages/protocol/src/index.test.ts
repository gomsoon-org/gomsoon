import { describe, expect, it } from "vitest";
import {
  DaemonConfigSchema,
  ModelDescriptorSchema,
  SidebarStateSchema,
} from "./index.js";

describe("@gomsoon/protocol schemas", () => {
  it("applies defaults to sidebar state", () => {
    const parsed = SidebarStateSchema.parse({});
    expect(parsed.version).toBe(0);
    expect(parsed.projectOrder).toEqual([]);
    expect(parsed.pinnedWorkspaceIds).toEqual([]);
    expect(parsed.visibility.showArchived).toBe(false);
    expect(parsed.visibility.showEmptyProjects).toBe(true);
  });

  it("validates daemon config defaults", () => {
    const parsed = DaemonConfigSchema.parse({});
    expect(parsed.host).toBe("127.0.0.1");
    expect(parsed.port).toBe(7420);
  });

  it("parses model descriptors", () => {
    const model = ModelDescriptorSchema.parse({
      id: "claude-sonnet-4",
      label: "Claude Sonnet 4",
      provider: "claude",
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "medium", "high"],
    });
    expect(model.provider).toBe("claude");
    expect(model.reasoningLevels).toHaveLength(3);
  });
});
