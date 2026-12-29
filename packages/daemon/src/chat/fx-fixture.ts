// Deterministic fx CLI fixture. Its frames follow fx 0.0.21, including the settings write of set_mode.
export const fxFixture = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const log = (entry) => {
  if (process.env.FX_LOG) appendFileSync(process.env.FX_LOG, JSON.stringify(entry) + "\\n");
};
if (args[0] !== "acp") {
  process.stderr.write("fx: unknown command\\n");
  process.exit(2);
}
if (process.env.NO_BROWSER !== "true") {
  process.stderr.write("expected NO_BROWSER=true\\n");
  process.exit(2);
}
if (args.includes("--help")) {
  console.log("fx acp\\n\\nStart an ACP server over stdio\\n\\nUsage:\\n  fx acp [--permission-mode <mode>]");
  process.exit(0);
}
log({ args });
if (process.env.FX_CRASH === "start") {
  process.stderr.write("fatal: cannot start\\n");
  process.exit(3);
}

const MODES = ["auto", "ask", "full-access"];
let mode = process.env.FX_IGNORE_MODE === "1" ? "full-access" : args[args.lastIndexOf("--permission-mode") + 1];
if (!MODES.includes(mode)) process.exit(2);
let sessionId = "fx-session-1";
let model = "m1";
let promptId = null;

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (text) =>
  update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text } });
const session = () => ({
  configOptions: [
    { id: "provider", category: "model_config", type: "select", currentValue: "local", options: [{ value: "local", name: "local" }] },
    {
      id: "model", category: "model", type: "select", currentValue: model,
      options: [{ value: "m1", name: "Model 1" }, { value: "m2", name: "Model 2" }],
    },
    { id: "mode", category: "mode", type: "select", currentValue: mode, options: MODES.map((value) => ({ value, name: value })) },
    { id: "effort", category: "thought_level", type: "select", currentValue: model === "m1" ? "low" : "deep_v2",
      options: model === "m1" ? [{ value: "low", name: "Low" }] : [{ value: "deep_v2", name: "Deep v2" }] },
  ],
  modes: { currentModeId: mode, availableModes: MODES.map((id) => ({ id, name: id })) },
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  const result = (value) => send({ id, result: value });
  const fail = (code, message) => send({ id, error: { code, message } });
  const signedOut = () => fail(-32000, "fx needs access to Vercel AI Gateway. Run fx login to sign in.");

  if (!method) {
    const outcome = msg.result.outcome;
    const chosen = outcome.optionId ?? outcome.outcome;
    update({ sessionUpdate: "tool_call_update", toolCallId: "call1", status: chosen === "allow_once" ? "completed" : "failed" });
    say("tool:" + chosen);
    send({ id: promptId, result: { stopReason: "end_turn" } });
    return;
  }
  if (method === "initialize") {
    return result({
      protocolVersion: Number(process.env.FX_PROTOCOL ?? 1),
      agentInfo: { name: "fx", title: "fx", version: "0.0.21" },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true } },
      authMethods: [],
    });
  }
  if (method === "session/new") {
    if (process.env.FX_SIGNED_OUT === "1") return signedOut();
    return result({ sessionId, ...session() });
  }
  if (method === "session/load") {
    if (process.env.FX_SIGNED_OUT === "1") return signedOut();
    if (process.env.FX_BUSY === "1") return fail(-32603, "Session is busy");
    sessionId = params.sessionId;
    say("replayed-history");
    return result(session());
  }
  if (method === "session/set_config_option" && params.configId === "model") {
    if (!["m1", "m2"].includes(params.value)) return fail(-32602, "Unknown model");
    model = params.value;
    return result({ configOptions: session().configOptions });
  }
  if (method === "session/cancel") {
    if (promptId !== null) send({ id: promptId, result: { stopReason: "cancelled" } });
    return;
  }
  if (method === "session/prompt") {
    promptId = id;
    const text = params.prompt.map((block) => block.text ?? "").join("");
    if (text.includes("fail")) return fail(-32603, "The model request failed");
    if (text.includes("crash")) {
      process.stderr.write("fatal: lost the model\\n");
      process.exit(4);
    }
    if (text.includes("use-tool")) {
      const toolCall = {
        toolCallId: "call1", name: "shell", title: "shell.run touch a.txt", kind: "execute", status: "pending",
        rawInput: { action: "run", command: "touch a.txt" },
      };
      update({ sessionUpdate: "tool_call", ...toolCall, title: "Running" });
      return send({
        id: 1,
        method: "session/request_permission",
        params: {
          sessionId, toolCall,
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    }
    if (text.includes("hang")) return say("working...");
    say("fx[" + model + "|" + mode + "]:");
    say(text);
    update({ sessionUpdate: "usage_update", used: 105, size: 32768 });
    return result({ stopReason: "end_turn", usage: { totalTokens: 105, inputTokens: 100, outputTokens: 5 } });
  }
  return fail(-32601, "Method not found: " + method);
});
`;
