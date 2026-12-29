// A scriptable ACP agent for custom providers. CONFIG picks what it supports, and LOG records
// every message the daemon writes, so tests can check the wire traffic itself.
export const customAcpFixture = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const config = JSON.parse(process.env.CONFIG);
if (config.exit) { process.stderr.write(config.exit); process.exit(3); }

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

let promptId;
let sessionId;
const askPermission = (id) => send({
  id, method: "session/request_permission",
  params: {
    sessionId,
    // Only the call id is required; the details came with the tool_call update.
    toolCall: { toolCallId: "call-1" },
    options: (config.options ?? ["allow_always", "allow_once", "reject_once"])
      .map((kind) => ({ optionId: kind + "-id", name: kind, kind })),
  },
});
const startTool = (path) => update(sessionId, {
  sessionUpdate: "tool_call", toolCallId: "call-1", title: "Write notes", kind: "edit",
  status: "pending", rawInput: { path },
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  appendFileSync(process.env.LOG, line + "\\n");
  const { id, method, params } = msg;
  const result = (value) => send({ id, result: value });
  const fail = (code, message) => send({ id, error: { code, message } });

  if (!method) {
    if (id === "perm") {
      const chosen = msg.result.outcome.optionId ?? msg.result.outcome.outcome;
      update(sessionId, {
        sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "outcome " + chosen } }],
      });
      say(sessionId, "answered " + chosen);
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
    if (id === "late") send({ id: promptId, result: { stopReason: "cancelled" } });
    return;
  }
  if (method === "initialize") {
    if (config.initError) return fail(-32000, config.initError);
    return result(config.init ?? {});
  }
  if (method === "session/new") {
    sessionId = config.sessionId ?? "native-1";
    return result({ sessionId, configOptions: config.configOptions, ...(config.modes ? { modes: config.modes } : {}) });
  }
  if (method === "session/load") {
    sessionId = params.sessionId;
    say(sessionId, "replayed history");
    return result(null);
  }
  if (method === "session/set_config_option" && params.configId === "engine" && params.value === "small")
    return result({ configOptions: config.configOptions.map(o => o.id === params.configId ? { ...o, currentValue: params.value } : o) });
  if (method === "session/set_mode" && config.modes) return result({});
  if (method === "session/cancel") {
    if (config.lateRequest) askPermission("late");
    else if (config.workflows) send({ id: promptId, result: { stopReason: "cancelled" } });
    return;
  }
  if (method === "session/prompt") {
    promptId = id;
    const text = params.prompt.map((p) => p.text ?? "").join("");
    if (config.workflows && text === "bad-key") return fail(-32000, "Authentication required");
    if (config.workflows && text === "crash") process.exit(4);
    if (text.endsWith("use tool")) {
      startTool(text.startsWith("other") ? "secrets.txt" : "notes.txt");
      return askPermission("perm");
    }
    if (text.endsWith("wait")) return say(sessionId, "working");
    say(sessionId, "reply to " + text);
    return result({ stopReason: "end_turn" });
  }
  fail(-32601, "Method not found: " + method);
});
`;
