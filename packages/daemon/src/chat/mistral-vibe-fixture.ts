// Deterministic vibe-acp fixture for Mistral Vibe discovery and ACP turn tests.
export const mistralVibeFixture = String.raw`
import readline from "node:readline";

const env = process.env;
if (env.VIBE_EXIT_CODE) {
  process.stderr.write(env.VIBE_STDERR ?? "vibe-acp failed to start\n");
  process.exit(Number(env.VIBE_EXIT_CODE));
}

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionId, body) =>
  send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

let sessionId;
let resumed = false;
let activePromptId;
let cancelled = false;

const models = {
  currentModelId: "devstral-2",
  availableModels: [
    {
      modelId: "devstral-2",
      name: "Devstral 2",
      description: "Mistral coding model",
      _meta: { thinking_levels: ["low", "medium", "high"] },
    },
    {
      modelId: "mistral-large-latest",
      name: "Mistral Large",
    },
  ],
};

const configOptions = [
  {
    id: "model",
    category: "model",
    currentValue: "devstral-2",
    options: [
      { value: "devstral-2", name: "Devstral 2", description: "Mistral coding model" },
      { value: "mistral-large-latest", name: "Mistral Large" },
    ],
  },
];

const modes = {
  currentModeId: "ask",
  availableModes: [
    { id: "ask", name: "Ask" },
    { id: "accept-edits", name: "Accept edits" },
    { id: "auto-approve", name: "Auto approve" },
  ],
};

const useConfigOptions = env.VIBE_USE_CONFIG_OPTIONS === "1";

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  const reply = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });

  if (!method) {
    if (id === "vibe-perm" && activePromptId !== undefined) {
      const chosen = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome ?? "cancelled";
      const approved = chosen === "allow-once";
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "vibe-call-1",
        status: approved ? "completed" : "failed",
        rawOutput: approved ? "ran echo hi" : "permission denied",
      });
      say(sessionId, approved ? "decision yes" : "decision no");
      const doneId = activePromptId;
      activePromptId = undefined;
      send({ id: doneId, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (method === "initialize") {
    return reply({
      protocolVersion: 1,
      agentInfo: { name: "mistral-vibe", version: "3.3.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: env.VIBE_IMAGES === "1" },
      },
    });
  }

  if (method === "_auth/status") {
    if (env.VIBE_AUTH_UNSUPPORTED === "1") return fail(-32601, "Method not found");
    if (env.VIBE_CONFIG_ERROR) {
      return reply({ authenticated: false, configError: env.VIBE_CONFIG_ERROR });
    }
    if (env.VIBE_UNAUTHENTICATED === "1") {
      return reply({ authenticated: false, authState: "unauthenticated" });
    }
    return reply({ authenticated: true, authState: "authenticated" });
  }

  if (method === "session/new") {
    if (env.VIBE_SESSION_AUTH_ERROR === "1") {
      return fail(-32000, "Missing MISTRAL_API_KEY");
    }
    sessionId = "vibe-session-1";
    resumed = false;
    return reply(useConfigOptions ? { sessionId, configOptions, modes } : { sessionId, models, modes });
  }

  if (method === "session/load") {
    sessionId = params.sessionId;
    resumed = true;
    say(sessionId, "replayed history");
    return reply(useConfigOptions ? { configOptions, modes } : { modes });
  }

  if (method === "session/set_mode") {
    return reply({});
  }

  if (method === "session/set_config_option") {
    const valid =
      params.configId === "model" &&
      configOptions[0].options.some((opt) => opt.value === params.value);
    if (!valid) return fail(-32602, "Unknown config option");
    configOptions[0].currentValue = params.value;
    return reply({ configOptions });
  }

  if (method === "session/set_model") {
    const valid = models.availableModels.some((m) => m.modelId === params.modelId);
    if (!valid) return fail(-32602, "Unknown model");
    return reply({});
  }

  if (method === "session/cancel") {
    cancelled = true;
    if (activePromptId !== undefined) {
      const doneId = activePromptId;
      activePromptId = undefined;
      send({ id: doneId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((block) => block.text ?? "").join("");
    if (text === "fail") {
      return fail(-32001, "Mistral Vibe fixture failure");
    }
    if (text === "unconfigured") {
      return fail(-32000, "API key not configured");
    }
    if (text === "permission") {
      activePromptId = id;
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "vibe-call-1",
        title: "bash",
        kind: "execute",
        status: "pending",
        rawInput: { command: "echo hi" },
      });
      return send({
        id: "vibe-perm",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "vibe-call-1",
            title: "bash",
            rawInput: { command: "echo hi" },
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
    }
    if (text === "hang") {
      activePromptId = id;
      say(sessionId, (resumed ? "resumed " : "new ") + text);
      return;
    }
    say(sessionId, (resumed ? "resumed " : "new ") + text);
    update(sessionId, { sessionUpdate: "usage_update", used: 1200, size: 262144 });
    return reply({ stopReason: cancelled ? "cancelled" : "end_turn" });
  }

  return fail(-32601, "Method not found: " + method);
});
`;
