// Deterministic OpenCode ACP CLI fixture. It loads the plugin that Gomsoon passes in
// OPENCODE_CONFIG_CONTENT the way OpenCode does, so permissions come from the real policy.
// It answers like OpenCode 2; OPENCODE_FIXTURE_V1=1 switches to the OpenCode 1 behavior.
export const opencodeFixture = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import readline from "node:readline";

const env = process.env;
const v1 = env.OPENCODE_FIXTURE_V1 === "1";
const args = process.argv.slice(2);
const log = (line) => {
  if (env.OPENCODE_LOG) appendFileSync(env.OPENCODE_LOG, line + "\\n");
};
if (args[0] === "session" && args[1] === "delete") {
  log(JSON.stringify({ method: "cli/session/delete", params: { sessionId: args[2] } }));
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write("Expected the acp command\\n");
  process.exit(2);
}
if (env.OPENCODE_EXIT_CRASH === "1") {
  process.stderr.write("fatal: unexpected crash\\n");
  process.exit(3);
}

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionId, body) =>
  send({ method: "session/update", params: { sessionId, update: body } });

const matches = (text, pattern) =>
  new RegExp("^" + [...pattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[^\\w]/g, "\\\\$&"))).join("") + "$", "s").test(text);
const agents = new Map([["build", {}], ["plan", { permission: { edit: "deny" } }]]);
const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT || "{}");
let evaluate = () => "allow";
if (env.OPENCODE_IGNORE_PLUGINS !== "1") {
  for (const [spec, options] of content.plugin ?? []) {
    const directory = fileURLToPath(spec);
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const { default: plugin } = await import(pathToFileURL(join(directory, manifest.exports["./server"])).href);
    if (v1) {
      const config = { permission: content.permission, agent: { plan: { permission: { edit: "deny" } } } };
      const hooks = await plugin.server({}, options);
      await hooks.config(config);
      for (const [name, agent] of Object.entries(config.agent)) agents.set(name, agent);
      evaluate = (agent, action) => {
        let effect = "allow";
        for (const rules of [config.permission, agents.get(agent)?.permission])
          for (const [key, value] of Object.entries(rules ?? {}))
            if (matches(action, key) && typeof value === "string") effect = value;
        return effect;
      };
    } else {
      const hooks = [];
      await plugin.setup({
        options,
        tool: { hook: async () => {} },
        permission: { hook: async (_name, callback) => void hooks.push(callback) },
        agent: {
          transform: async (callback) =>
            callback({
              list: () => [...agents.values()].map((agent) => ({ permissions: [], ...agent })),
              update: (id, change) => {
                const agent = agents.get(id) ?? {};
                change(agent);
                agents.set(id, agent);
              },
            }),
        },
      });
      evaluate = (agent, action) => {
        if (agent === "plan" && action === "edit") return "deny";
        const event = { action, effect: "allow" };
        for (const hook of hooks) hook(event);
        return event.effect;
      };
    }
  }
}

const MODELS = [
  { value: "alpha/shared-model", name: "Alpha / Shared" },
  { value: "beta/shared-model", name: "Beta / Shared" },
];
let sessionId = "ses_fixture1";
let currentMode = env.OPENCODE_START_MODE || "build";
let effort = "default";
let currentModel = "alpha/shared-model";
let promptId = null;
const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
    options: env.OPENCODE_NO_MODELS === "1" ? [] : MODELS },
  ...(env.NO_INITIAL_EFFORT && currentModel === MODELS[0].value ? [] : [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort,
    options: [{ value: "low", name: "Low" }, { value: "default", name: "Default" }] }]),
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: currentMode,
    options: [...agents.keys()].map((value) => ({ value, name: value })) },
];
const announce = () =>
  setTimeout(() =>
    update(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: ["review", ...(env.OPENCODE_LISTS_COMPACT === "1" ? ["compact"] : [])].map((name) => ({ name, description: name })),
    }), 20);
const say = (text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const finish = (stopReason) => {
  if (promptId === null) return;
  send({ id: promptId, result: { stopReason, _meta: {} } });
  promptId = null;
};
const ran = (how) => {
  if (env.OPENCODE_RAN) writeFileSync(env.OPENCODE_RAN, how);
  update(sessionId, {
    sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "command output" } }],
    rawOutput: { metadata: { exit: 0 } },
  });
  say("tool:" + how);
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  log(line);
  const { id, method, params, result: answer } = JSON.parse(line);
  const result = (value) => send({ id, result: value });
  const fail = (code, message, data) => send({ id, error: { code, message, data } });

  if (!method) {
    const chosen = answer?.outcome?.optionId ?? answer?.outcome?.outcome;
    if (id !== "perm-1" || promptId === null) return;
    if (chosen === "once" || chosen === "always") ran(chosen);
    else {
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "failed" });
      say("tool:" + chosen);
    }
    return finish(chosen === "reject" ? "cancelled" : "end_turn");
  }
  if (method === "initialize") {
    const reply = () => result({
      protocolVersion: Number(env.OPENCODE_PROTOCOL || 1),
      agentInfo: { name: "OpenCode", version: v1 ? "1.19.6" : "2.6.7" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { embeddedContext: true, image: true },
        sessionCapabilities: v1 ? { close: {} } : { close: {}, delete: {} },
      },
      authMethods: [{ id: "opencode-login", name: "Login with opencode" }],
    });
    return void setTimeout(reply, Number(env.OPENCODE_INIT_DELAY || 0));
  }
  if (method === "session/new" || method === "session/load") {
    if (env.OPENCODE_CATALOG_EMPTY === "1")
      return fail(-32603, "Internal error: No models are available", { errorName: "CatalogNotReady" });
    if (method === "session/load") {
      if (env.OPENCODE_LOAD_MISSING === "1") return fail(-32602, "Invalid params: session not found");
      sessionId = params.sessionId;
      say("replayed-history");
    }
    result({ ...(method === "session/new" ? { sessionId } : {}), configOptions: configOptions() });
    return announce();
  }
  if (method === "session/delete") return result({});
  if (method === "session/set_config_option") {
    if (params.configId === "mode") {
      if (!agents.has(params.value)) return fail(-32602, "mode not found: " + params.value);
      if (env.OPENCODE_STICKY_MODE !== "1") currentMode = params.value;
    } else if (params.configId === "model") {
      if (!MODELS.some((m) => m.value === params.value)) return fail(-32602, "model not found: " + params.value);
      if (env.MALFORMED_MODEL) return result({ configOptions: [{ id: "effort", options: 1 }] });
      if (env.MODEL_ERROR) return fail(-32603, "model unavailable");
      if (!env.STICKY_MODEL) currentModel = params.value;
      if (env.EMPTY_MODEL_RESPONSE) return result({});
    } else if (params.configId === "effort") {
      if (!env.OPENCODE_STICKY_EFFORT) effort = params.value;
    } else return fail(-32602, "unknown config option: " + params.configId);
    return result({ configOptions: configOptions() });
  }
  if (method === "session/cancel") return finish("cancelled");
  if (method === "session/prompt") {
    promptId = id;
    const text = (params.prompt ?? []).map((block) => block.text ?? "").join("");
    // OpenCode 1 ends the turn without a word when a leading slash names no command.
    if (v1 && text.trim().startsWith("/") && !/^\\/(review|compact)\\b/.test(text.trim())) return finish("end_turn");
    if (text.includes("bad-key")) {
      promptId = null;
      return v1
        ? fail(-32603, "Internal error: Invalid API key", { errorName: "APIError" })
        : fail(-32000, "Authentication required: provider authentication required", {});
    }
    if (text.includes("no-quota")) {
      promptId = null;
      return fail(-32003, "You have run out of credits", { errorName: "provider.quota" });
    }
    if (text.includes("crash")) {
      process.stderr.write("server exited unexpectedly\\n");
      process.exit(4);
    }
    if (text.includes("hang")) return say("working...");
    if (text.includes("use-tool")) {
      update(sessionId, {
        sessionUpdate: "tool_call", toolCallId: "call_1", title: "touch marker", kind: "execute",
        status: "pending", rawInput: { command: "touch marker" },
      });
      const effect = evaluate(currentMode, v1 ? "bash" : "shell");
      if (effect === "allow") {
        ran("unasked");
        return finish("end_turn");
      }
      return send({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "call_1", title: "touch marker", kind: "execute", rawInput: { command: "touch marker" } },
          options: [
            { optionId: "once", kind: "allow_once", name: "Allow once" },
            { optionId: "always", kind: "allow_always", name: "Always allow" },
            { optionId: "reject", kind: "reject_once", name: "Reject" },
          ],
        },
      });
    }
    say("opencode[" + currentModel + "|" + currentMode + "]:" + text);
    update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 128000, cost: { amount: 0, currency: "USD" } });
    return finish("end_turn");
  }
  return fail(-32601, "Method not found: " + method);
});
`;
