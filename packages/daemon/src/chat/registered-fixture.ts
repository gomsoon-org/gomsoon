// The adapter owns the command, args and env. No built-in CLI flags or account are needed.
export const registeredFixture = `
import readline from "node:readline";
if (process.argv.slice(2).join(" ") !== "custom-acp" || process.env.TEST_PROVIDER !== "yes") process.exit(1);
let loaded = false;
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const result = (result) => send({ id, result });
  if (method === "initialize") return result({ agentCapabilities: { loadSession: process.env.LOAD_SESSION !== "false" } });
  if (method === "session/new") return result({ sessionId: "native-5", modes: {} });
  if (method === "session/load" && params.sessionId === "native-5") {
    loaded = true;
    return result({ modes: {} });
  }
  if (method === "session/set_mode" && params.modeId === "confirm") return result({});
  if (method === "session/set_model" && params.modelId === "test-model") return result({});
  if (method === "session/prompt") {
    const prompt = params.prompt.map(p => p.text).join("");
    const text = loaded ? "resumed " + prompt : "new " + prompt;
    send({ method: "session/update", params: { sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    if (prompt === "hang") return;
    return result({ stopReason: "end_turn" });
  }
  send({ id, error: { code: -32602, message: "unexpected " + method } });
});
`;

export const cursorFixture = `#!${process.execPath}\n${registeredFixture
  .replace(/^if .*process.exit.*$/m, 'if (process.argv[2] !== "acp") process.exit(1);')
  .replace('"confirm"', '"ask"')}`;
