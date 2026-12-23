import { describe, expect, it } from "vitest";
import { scheduleTools, type ScheduleToolDeps } from "./tools.js";

describe("what a permission card shows", () => {
  it("shows the folder a change moves a schedule to", () => {
    const schedule = { id: "sch-1", name: "Report", prompt: "x", mode: "ask", cwd: "/old" };
    const update = scheduleTools({
      service: { get: () => schedule },
      chat: {},
      workspaces: { getWorkspace: () => ({ cwd: "/new" }) },
    } as unknown as ScheduleToolDeps).find((tool) => tool.name === "update_schedule")!;
    const context = { callerSessionId: "chat-1", mode: "ask" as const };
    expect(update.preview!({ scheduleId: "sch-1", workspaceId: "w" }, context)).toMatchObject({
      cwd: "/new",
    });
    expect(update.preview!({ scheduleId: "sch-1" }, context)).toMatchObject({ cwd: "/old" });
  });
});
