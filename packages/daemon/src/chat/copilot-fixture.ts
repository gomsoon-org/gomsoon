// Deterministic GitHub Copilot ACP CLI fixture for provider discovery, runtime, and relay tests.
export const copilotFixture = `
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (!args.includes("--acp")) {
  process.stderr.write("Expected --acp flag\\n");
  process.exit(2);
}

if (process.env.COPILOT_EXIT_AUTH === "1") {
  process.stderr.write("No authentication information found. Run 'copilot login' to authenticate.\\n");
  process.exit(1);
}

if (process.env.COPILOT_EXIT_CRASH === "1") {
  process.stderr.write("fatal: unexpected crash\\n");
  process.exit(3);
}

const logPath = process.env.COPILOT_LOG;
const log = (line) => {
  if (logPath) appendFileSync(logPath, line + "\\n");
};

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionId, body) =>
  send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const AGENT_MODE = "https://agentclientprotocol.com/protocol/session-modes#agent";
const PLAN_MODE = "https://agentclientprotocol.com/protocol/session-modes#plan";
const hasAllowAll = process.env.COPILOT_NO_ALLOW_ALL !== "1";

let sessionId = process.env.COPILOT_SESSION_ID || "copilot-sess-1";
let currentMode = AGENT_MODE;
let allowAll = process.env.COPILOT_INITIAL_ALLOW_ALL === "1" ? "on" : "off";
let currentModel = "claude-sonnet-4.5";
let promptId = null;

const buildConfigOptions = () => [
  {
    id: "model",
    category: "model",
    currentValue: currentModel,
    options: [
      { value: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
      { value: "gpt-5", name: "GPT-5" },
    ],
  },
  ...(hasAllowAll
    ? [
        {
          id: "allow_all",
          type: "select",
          currentValue: allowAll,
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ]
    : []),
  ...(process.env.COPILOT_INCLUDE_REASONING === "1"
    ? [
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ]
    : []),
];

const buildModes = () => ({
  currentModeId: currentMode,
  availableModes: [
    { id: AGENT_MODE, name: "Agent" },
    { id: PLAN_MODE, name: "Plan" },
  ],
});

const buildModels = () => ({
  currentModelId: currentModel,
  availableModels: [
    { modelId: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
    { modelId: "gpt-5", name: "GPT-5" },
  ],
});

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  log(line);
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  const result = (value) => send({ id, result: value });
  const fail = (code, message) => send({ id, error: { code, message } });

  if (!method) {
    if (id === "perm-1") {
      const chosen = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? "unknown";
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: chosen === "reject_once-id" || chosen === "cancelled" ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: "decision:" + chosen } }],
      });
      say(sessionId, "tool:" + chosen);
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (method === "initialize") {
    if (process.env.COPILOT_INIT_AUTH_ERROR === "1") {
      return fail(-32000, "Not authenticated. Please authenticate first.");
    }
    return result({
      protocolVersion: 1,
      agentInfo: { name: "github-copilot", version: "1.0.56" },
      agentCapabilities: {
        loadSession: process.env.COPILOT_NO_LOAD !== "1",
        promptCapabilities: { image: true },
      },
    });
  }

  if (method === "session/new") {
    if (process.env.COPILOT_SESSION_AUTH_ERROR === "1") {
      return fail(-32000, "Not authenticated. Run 'copilot login' to sign in.");
    }
    return result({
      sessionId,
      modes: buildModes(),
      models: buildModels(),
      configOptions: buildConfigOptions(),
    });
  }

  if (method === "session/load") {
    if (process.env.COPILOT_LOAD_AUTH_ERROR === "1") {
      return fail(-32000, "Not authenticated. Please authenticate first.");
    }
    sessionId = params.sessionId;
    say(sessionId, "replayed-history");
    if (process.env.COPILOT_LOAD_NULL === "1") {
      return result(null);
    }
    if (process.env.COPILOT_LOAD_OMITS_CONFIG === "1") {
      return result({ modes: buildModes(), models: buildModels() });
    }
    return result({
      modes: buildModes(),
      models: buildModels(),
      configOptions: buildConfigOptions(),
    });
  }

  if (method === "session/set_mode") {
    const allowed = [AGENT_MODE, PLAN_MODE];
    if (!allowed.includes(params.modeId)) {
      return fail(-32602, "Unsupported mode: " + params.modeId);
    }
    currentMode = params.modeId;
    return result({});
  }

  if (method === "session/set_config_option") {
    if (params.configId === "allow_all") {
      if (!hasAllowAll || !["on", "off"].includes(params.value)) {
        return fail(-32602, "Unsupported allow_all value");
      }
      if (params.value === "off" && process.env.COPILOT_REJECT_ALLOW_ALL_OFF === "1") {
        return fail(-32602, "Cannot disable allow_all");
      }
      allowAll =
        params.value === "on" && process.env.COPILOT_ALLOW_ALL_STICKY_OFF === "1"
          ? "off"
          : params.value;
      return result({ configOptions: buildConfigOptions() });
    }
    if (params.configId === "model") {
      if (!["claude-sonnet-4.5", "gpt-5"].includes(params.value)) {
        return fail(-32602, "Unknown model: " + params.value);
      }
      currentModel = params.value;
      return result({ configOptions: buildConfigOptions() });
    }
    return fail(-32602, "Unknown config option: " + params.configId);
  }

  if (method === "session/set_model") {
    if (!["claude-sonnet-4.5", "gpt-5"].includes(params.modelId)) {
      return fail(-32602, "Unknown model: " + params.modelId);
    }
    currentModel = params.modelId;
    return result({});
  }

  if (method === "session/cancel") {
    if (promptId !== null) {
      send({ id: promptId, result: { stopReason: "cancelled" } });
      promptId = null;
    }
    return;
  }

  if (method === "session/prompt") {
    promptId = id;
    const text = (params.prompt ?? []).map((block) => block.text ?? "").join("");
    if (process.env.COPILOT_PROMPT_ERROR === "1") {
      return fail(-32000, "Token limit exceeded for this turn");
    }
    if (process.env.COPILOT_PROMPT_CRASH === "1") {
      process.stderr.write("Using GitHub token from environment\\n");
      process.exit(4);
    }
    update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 128000 });
    if (text.includes("use-tool")) {
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Edit file",
        kind: "edit",
        status: "pending",
        rawInput: { path: "app.ts" },
      });
      return send({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tool-1", title: "Edit file", rawInput: { path: "app.ts" } },
          options: [
            { optionId: "allow_always-id", name: "Always", kind: "allow_always" },
            { optionId: "allow_once-id", name: "Once", kind: "allow_once" },
            { optionId: "reject_once-id", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    }
    if (text.includes("hang")) {
      say(sessionId, "working...");
      return;
    }
    say(sessionId, "copilot[" + currentModel + "|" + allowAll + "]:" + text);
    promptId = null;
    return result({ stopReason: "end_turn" });
  }

  return fail(-32601, "Method not found: " + method);
});
`;
