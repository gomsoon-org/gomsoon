import { describe, expect, it } from "vitest";
import type { PermissionMode } from "@gomsoon/protocol";
import { AgentToolRegistry, type AgentToolDefinition } from "./registry.js";

function makeRegistry(approved: boolean | (() => boolean) = true) {
  const asked: string[] = [];
  const registry = new AgentToolRegistry({
    approve: async (_context, tool) => {
      asked.push(tool.name);
      return typeof approved === "function" ? approved() : approved;
    },
  });
  return { registry, asked };
}

function tool(overrides: Partial<AgentToolDefinition> = {}): AgentToolDefinition {
  return {
    name: "echo",
    description: "Echo the text",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, times: { type: "integer" } },
      required: ["text"],
    },
    handler: (args) => ({ said: args["text"] }),
    ...overrides,
  };
}

const context = (mode: PermissionMode) => ({ callerSessionId: "chat-caller", provider: "claude" as const, mode });

describe("AgentToolRegistry", () => {
  it("lists registered tools and removes one through the returned function", () => {
    const { registry } = makeRegistry();
    const unregister = registry.register(tool());
    expect(registry.list().map((t) => t.name)).toEqual(["echo"]);
    unregister();
    expect(registry.list()).toEqual([]);
  });

  it("refuses two tools with the same name", () => {
    const { registry } = makeRegistry();
    registry.register(tool());
    expect(() => registry.register(tool())).toThrow(/already registered/);
  });

  it("runs a tool without asking in Claude auto mode", async () => {
    const { registry, asked } = makeRegistry();
    registry.register(tool());
    await expect(registry.call("echo", { text: "hi" }, context("auto"))).resolves.toEqual({
      said: "hi",
    });
    expect(asked).toEqual([]);
  });

  it("treats a tool without a declared access as one that changes things", async () => {
    let ran = 0;
    const { registry } = makeRegistry();
    registry.register(tool({ handler: () => (ran += 1) }));
    await expect(registry.call("echo", { text: "x" }, context("plan"))).rejects.toThrow(
      /plan mode/,
    );
    expect(ran).toBe(0);
  });

  it("asks the user in ask mode and does not run a denied call", async () => {
    let ran = 0;
    const { registry, asked } = makeRegistry(false);
    registry.register(tool({ handler: () => (ran += 1) }));
    await expect(registry.call("echo", { text: "x" }, context("ask"))).rejects.toThrow(/denied/);
    expect(asked).toEqual(["echo"]);
    expect(ran).toBe(0);
  });

  it("runs read tools in every mode without asking", async () => {
    const { registry, asked } = makeRegistry(false);
    registry.register(tool({ access: "read" }));
    for (const mode of ["auto", "ask", "plan"] as const) {
      await expect(registry.call("echo", { text: mode }, context(mode))).resolves.toEqual({
        said: mode,
      });
    }
    expect(asked).toEqual([]);
  });

  it("rejects arguments that do not match the input schema", async () => {
    const { registry } = makeRegistry();
    registry.register(tool());
    await expect(registry.call("echo", {}, context("auto"))).rejects.toThrow(/text/);
    await expect(registry.call("echo", { text: 4 }, context("auto"))).rejects.toThrow(/text/);
    await expect(
      registry.call("echo", { text: "a", times: 1.5 }, context("auto")),
    ).rejects.toThrow(/times/);
    await expect(registry.call("echo", { text: "a", extra: 1 }, context("auto"))).rejects.toThrow(
      /extra/,
    );
  });

  it("rejects an unknown tool", async () => {
    const { registry } = makeRegistry();
    await expect(registry.call("missing", {}, context("auto"))).rejects.toThrow(/Unknown tool/);
  });

  it("checks again after the user approves, because things may have changed", async () => {
    let allowed = true;
    let ran = 0;
    const { registry } = makeRegistry(() => !(allowed = false));
    registry.register(
      tool({
        check: () => {
          if (!allowed) throw new Error("no longer possible");
        },
        handler: () => (ran += 1),
      }),
    );
    await expect(registry.call("echo", { text: "x" }, context("ask"))).rejects.toThrow(
      /no longer possible/,
    );
    expect(ran).toBe(0);
  });

  it("does not run a tool that was removed while the user was deciding", async () => {
    let ran = 0;
    let unregister = () => {};
    const { registry } = makeRegistry(() => {
      unregister();
      return true;
    });
    unregister = registry.register(tool({ handler: () => (ran += 1) }));
    await expect(registry.call("echo", { text: "x" }, context("ask"))).rejects.toThrow(
      /Unknown tool/,
    );
    expect(ran).toBe(0);
  });
});
