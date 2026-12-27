import { describe, expect, it } from "vitest";
import { AgentToolError } from "../agent-tools/registry.js";
import { ScheduleError } from "./service.js";
import { scheduleTools, type ScheduleToolDeps } from "./tools.js";

const caller = { callerSessionId: "chat-1", provider: "codex" } as const;

it("tells an agent that asks for the list why there is none", () => {
  const list = () => {
    throw new ScheduleError("The schedules folder could not be read", 503);
  };
  const tool = scheduleTools({ service: { list } } as unknown as ScheduleToolDeps).find(
    (item) => item.name === "list_schedules",
  )!;
  expect(() => tool.handler({}, { ...caller, mode: "ask" })).toThrow(AgentToolError);
});

describe("what a permission card shows", () => {
  it("shows the folder a change moves a schedule to", () => {
    const schedule = { id: "sch-1", name: "Report", prompt: "x", provider: "codex", mode: "ask", cwd: "/old" };
    const update = scheduleTools({
      service: { get: () => schedule },
      chat: {},
      workspaces: { getWorkspace: () => ({ cwd: "/new" }) },
    } as unknown as ScheduleToolDeps).find((tool) => tool.name === "update_schedule")!;
    const context = { ...caller, mode: "ask" as const };
    expect(update.preview!({ scheduleId: "sch-1", workspaceId: "w" }, context)).toMatchObject({
      cwd: "/new",
    });
    expect(update.preview!({ scheduleId: "sch-1" }, context)).toMatchObject({ cwd: "/old" });
  });
});

describe("full access", () => {
  const tools = (created: unknown[] = []) =>
    scheduleTools({
      service: {
        create: async (input: unknown) => (created.push(input), { id: "sch-1", ...(input as object) }),
        get: () => ({ id: "sch-1", name: "Report", prompt: "x", mode: "full", cwd: "/repo" }),
      },
      chat: { peekSession: () => ({ provider: "codex", cwd: "/repo" }) },
      workspaces: { getWorkspace: () => ({ cwd: "/repo" }) },
    } as unknown as ScheduleToolDeps);
  const tool = (name: string, created?: unknown[]) => tools(created).find((t) => t.name === name)!;
  const args = { prompt: "x", cron: "0 9 * * *" };
  const from = (mode: "full" | "auto") => ({ ...caller, mode });

  it("passes from a full access chat to the schedule it makes", async () => {
    const created: unknown[] = [];
    const create = tool("create_schedule", created);
    expect(() => create.check!({ ...args, mode: "full" }, from("full"))).not.toThrow();
    await create.handler(args, from("full"));
    expect(created[0]).toMatchObject({ mode: "full" });
    expect(create.preview!(args, from("full"))).toMatchObject({
      summary: expect.stringContaining("in full mode"),
    });
    // A provider with no full access mode runs in its auto mode, and the card says so.
    expect(create.preview!({ ...args, provider: "claude" }, from("full"))).toMatchObject({
      summary: expect.stringContaining("in auto mode"),
    });
    expect(create.inputSchema).toMatchObject({
      properties: { mode: { enum: expect.arrayContaining(["full"]) } },
    });
  });

  it("is out of reach of a chat that does not have it", () => {
    const auto = from("auto");
    for (const [name, input] of [
      ["create_schedule", { ...args, mode: "full" }],
      ["update_schedule", { scheduleId: "sch-1", prompt: "something else" }],
      ["run_schedule_once", { scheduleId: "sch-1" }],
      ["resume_schedule", { scheduleId: "sch-1" }],
    ] as const) {
      expect(() => tool(name).check!(input, auto), name).toThrow(/full mode/);
    }
  });
});
