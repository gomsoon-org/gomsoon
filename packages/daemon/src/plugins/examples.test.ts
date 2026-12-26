/** The example plugins that add to the app's screens, run as a user would install them. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentToolRegistry } from "../agent-tools/registry.js";
import { PluginManager } from "./manager.js";

const EXAMPLES = fileURLToPath(new URL("../../../plugin-sdk/examples/", import.meta.url));
const AGENT = { id: "chat-1", workspaceId: "w1", directory: "/tmp", provider: "claude" as const, title: "T" };
const CONTEXT = { callerSessionId: "chat-1", provider: "claude", mode: "auto" } as const;

let root: string;
let plugins: PluginManager;
let registry: AgentToolRegistry;
let calls: Array<[string, unknown]>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gomsoon-examples-"));
  calls = [];
  registry = new AgentToolRegistry({ approve: async () => true });
  plugins = new PluginManager({
    dir: path.join(root, "home"),
    appVersion: "0.1.0",
    registry,
    env: process.env,
    agentFor: () => AGENT,
    onSdk: async (_id, method, args) => {
      calls.push([method, args]);
      return method === "storage.get" ? undefined : null;
    },
    onPublish: () => {},
    onChange: () => {},
    onRemoved: async () => {},
    timing: { stopStepMs: 200 },
  });
  await plugins.start();
});

afterEach(async () => {
  await plugins.close();
  await rm(root, { recursive: true, force: true });
});

const install = (name: string) => plugins.install(path.join(EXAMPLES, name), true);
const request = <Output,>(id: string, name: string, input?: unknown) =>
  plugins.request(id, name, input) as Promise<Output>;

describe("the example plugins with screens", () => {
  it.each(["issue-list", "confirm-card", "snippets"])("%s runs, with an app part", async (name) => {
    const summary = await install(name);
    expect(summary.error).toBeNull();
    expect(summary).toMatchObject({ status: "running", app: { api: 1 } });
  });

  async function ask() {
    const answer = registry.call("ask_user_to_confirm", { question: "Send it?" }, CONTEXT);
    let waiting: Array<{ id: string }> = [];
    await expect.poll(async () => (waiting = await request("confirm-card", "waiting", { agentId: "chat-1" }))).toHaveLength(1);
    return { answer, id: waiting[0]!.id };
  }

  it("takes one answer to a question, and leaves a line in the chat that asked", async () => {
    await install("confirm-card");
    const { answer, id } = await ask();
    await expect(request("confirm-card", "waiting", { agentId: "other" })).resolves.toEqual([]);
    const both = await Promise.all([
      request("confirm-card", "answer", { id, confirmed: true }),
      request("confirm-card", "answer", { id, confirmed: false }),
    ]);
    expect(both).toEqual([{ taken: true }, { taken: false }]);
    await expect(answer).resolves.toBe("confirmed");
    expect(calls.filter(([method]) => method === "agents.note")).toEqual([
      ["agents.note", { agentId: "chat-1", text: "Send it? — Confirmed" }],
    ]);
  });

  it("takes the question back when the reply that asked ends", async () => {
    await install("confirm-card");
    const { answer, id } = await ask();
    plugins.emit("agent.turn.finished", { agent: AGENT, outcome: "cancelled", error: null });
    await expect(answer).resolves.toBe("not answered");
    await expect(request("confirm-card", "answer", { id, confirmed: true })).resolves.toEqual({ taken: false });
  });
});
