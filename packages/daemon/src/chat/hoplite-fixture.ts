import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// A deterministic `hoplite acp`. The daemon starts it with a small environment, so what it does comes
// from config.json beside it, read on each launch. threads.json stands for the threads in the cloud,
// which outlive the process, and wire.ndjson records every message the daemon writes.
const hopliteFixture = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const home = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
const threadsFile = join(home, "threads.json");
const threads = existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, "utf8")) : [];
const log = (entry) => appendFileSync(join(home, "wire.ndjson"), JSON.stringify(entry) + "\n");
log({ launch: process.argv.slice(2), env: process.env });

const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const say = (sessionId, text, meta) => update(sessionId, {
  sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(meta ? { _meta: { hoplite: meta } } : {}),
});
const url = (id) => "https://app.hoplite.example/threads/" + id;
const configOptions = [{
  type: "select", id: "model", category: "model", currentValue: "kimi-k3",
  options: [{ value: "kimi-k3", name: "Kimi K3" }, { value: "opus", name: "Opus" }],
}];

if (config.crash) {
  console.error(config.crash);
  process.exit(1);
}
let sessionId;
let resumed = false;
let promptId;
if (config.signedOut === "split") {
  process.stderr.write("hoplite acp: not signed ");
  setTimeout(() => process.stderr.write("in to Hoplite (no key)\n"), 100);
} else if (config.signedOut) {
  console.error("hoplite acp: not signed in to Hoplite (no key); the first session signs in");
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  const reply = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  const finish = (stopReason, hoplite) => {
    send({ id: promptId, result: { stopReason, ...(hoplite ? { _meta: { hoplite } } : {}) } });
    promptId = undefined;
  };

  if (!method) {
    const outcome = msg.result?.outcome;
    if (id === "withdrawn") finish("end_turn");
    if (id === "perm") {
      say(sessionId, outcome.optionId === "approve" ? "approved" : "rejected");
      finish("end_turn");
    }
    // A cancelled question stays open in the cloud until someone answers it there.
    if (id === "question") setTimeout(() => {
      say(sessionId, outcome.outcome === "cancelled" ? "answered in Hoplite" : "chose " + outcome.optionId);
      finish("end_turn");
    }, 50);
    return;
  }
  if (method === "initialize") return reply({
    protocolVersion: 1,
    agentInfo: { name: "Hoplite", version: "1.0.0" },
    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
    authMethods: [{ id: "hoplite-login", name: "Sign in to Hoplite" }],
  });
  if (method === "session/new" || method === "session/load") {
    if (config.signedOut) {
      // The real CLI answers only after the browser sign-in.
      if (config.signedOut !== "split") console.error("hoplite acp: signing in to Hoplite: opening your browser");
      return;
    }
    if (config.noProject) return fail(-32000, "No Hoplite project for " + params.cwd +
      " (no GitHub remote). Open a repository linked to a Hoplite project, or add --project <id>.");
    if (config.openError) return fail(config.openError.code, config.openError.message);
  }
  if (method === "session/new") {
    sessionId = "thread-" + (threads.length + 1);
    return reply({ sessionId, configOptions, _meta: { hoplite: { threadUrl: url(sessionId) } } });
  }
  if (method === "session/load") {
    if (!threads.includes(params.sessionId)) return fail(-32002, "Session not found.");
    sessionId = params.sessionId;
    resumed = true;
    // The service derives a message's ID from the one that the client gave it.
    const sent = existsSync(join(home, "sent.json")) ? JSON.parse(readFileSync(join(home, "sent.json"), "utf8")) : "none";
    for (const { role, text, other } of config.replay ?? [{ role: "agent", text: "replayed history" }]) {
      update(sessionId, { sessionUpdate: role + "_message_chunk", content: { type: "text", text },
        ...(role === "user" ? { _meta: { hoplite: { messageId: other ? "msg_other" : "acp_0a1b_" + sent } } } : {}) });
    }
    const { activeRun = null, lastRun, follow } = config;
    const answer = { id, result: { configOptions, _meta: { hoplite: { threadUrl: url(sessionId), activeRun, lastRun } } } };
    if (!follow) return send(answer);
    // One write, as when the service answers and the run's activity follows at once.
    const status = (value) => ({ method: "_hoplite/run_status", params: { sessionId, runId: activeRun.runId, status: value } });
    process.stdout.write([
      answer, status("running"),
      { method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: follow.text },
      } } },
      ...(follow.failure ? [{ method: "_hoplite/run_failed", params: { sessionId, runId: activeRun.runId, failure: follow.failure } }] : []),
      ...(follow.status ? [status(follow.status)] : []),
    ].map((entry) => JSON.stringify({ jsonrpc: "2.0", ...entry }) + "\n").join(""));
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") configOptions[0].currentValue = params.value;
    return config.retiredModel ? fail(-32602, "This model is no longer offered") : reply({ configOptions });
  }
  // Only this stops a run that this client did not prompt.
  if (method === "_hoplite/thread/compact") {
    reply({ result: { threadId: sessionId, runId: "compact-1", status: "running" } });
    return send({ method: "_hoplite/run_status", params: { sessionId, runId: "compact-1", status: "completed" } });
  }
  if (method === "_hoplite/thread/stop") {
    const { runId } = config.activeRun;
    log({ stopped: sessionId });
    reply({ stopped: true, runId });
    return send({ method: "_hoplite/run_status", params: { sessionId, runId, status: "cancelled" } });
  }
  if (method === "session/cancel") {
    if (promptId === undefined || config.ignoreCancel) return;
    // Longer than the grace a local CLI gets: the stop has to reach the service first.
    setTimeout(() => {
      log({ stopped: sessionId });
      finish("cancelled");
    }, 900);
    return;
  }
  if (method !== "session/prompt") return fail(-32601, "Method not found: " + method);

  promptId = id;
  const text = params.prompt.map((block) => block.text ?? "").join("");
  if (config.activeRun && params._meta?.hoplite?.delivery !== "steer") return fail(-32003, "prompt_in_flight");
  if (text.endsWith("never arrives")) return fail(-32003, "Hoplite is not available");
  if (!threads.includes(sessionId)) {
    threads.push(sessionId);
    writeFileSync(threadsFile, JSON.stringify(threads));
  }
  writeFileSync(join(home, "sent.json"), JSON.stringify(params._meta?.hoplite?.clientMessageId ?? "none"));
  if (text.endsWith("lose connection")) return fail(-32003, "connection was lost and the run could not be followed");
  if (text.endsWith("lose process")) process.exit(1);
  if (text.endsWith("partial")) {
    say(sessionId, "half a reply");
    return setTimeout(() => fail(-32003, "connection was lost and the run could not be followed"), 20);
  }
  if (text.endsWith("no credits")) {
    say(sessionId, "Out of credits", { failureNotice: true, runId: "run-1" });
    return finish("refusal", { failure: {
      code: "platform_inference_credits_exhausted", category: "credits",
      title: "Out of credits", message: "Add prepaid credits, then retry the run." + (config.leak ?? ""),
    } });
  }
  if (text.endsWith("wait")) return say(sessionId, "working");
  if (text.endsWith("run a command")) {
    const toolCall = { toolCallId: "call-1", title: "Run echo hi", kind: "execute", rawInput: { command: "echo hi" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...toolCall });
    return send({ id: "perm", method: "session/request_permission", params: { sessionId, toolCall, options: [
      { optionId: "approve", name: "Approve", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ] } });
  }
  if (text.endsWith("decide elsewhere")) {
    const toolCall = { toolCallId: "call-2", title: "Run echo hi", kind: "execute", rawInput: { command: "echo hi" } };
    send({ id: "withdrawn", method: "session/request_permission", params: { sessionId, toolCall, options: [
      { optionId: "approve", name: "Approve", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ] } });
    return setTimeout(() => {
      send({ method: "$/cancel_request", params: { requestId: "withdrawn" } });
      say(sessionId, "approved in Hoplite");
    }, 300);
  }
  if (text.endsWith("ask me")) return send({ id: "question", method: "session/request_permission", params: {
    sessionId,
    toolCall: {
      toolCallId: "call-ask", title: "Database: Which database? (1/2)",
      content: [{ type: "content", content: { type: "text", text:
        "Which database?\n\nPostgres: The existing one\nSQLite: A local file\n\nTo write your own answer, answer in Hoplite: " +
        url(sessionId) + (config.leak ?? "") + "\nSkip declines the question." } }],
      _meta: { hoplite: { approvalId: "appr-1", question: { index: 0, header: "Database", prompt: "Which database?" } } },
    },
    options: [
      { optionId: "option_1", name: "Postgres", kind: "allow_once" },
      { optionId: "option_2", name: "SQLite", kind: "allow_once" },
      { optionId: "skip", name: "Skip", kind: "reject_once" },
    ],
  } });
  say(sessionId, (resumed ? "resumed " : "new ") + text);
  update(sessionId, { sessionUpdate: "usage_update", used: 48000, size: 262144 });
  finish("end_turn");
});
`;

export interface HopliteFixtureConfig {
  /** "split" writes the notice in two parts, and says it only once. */
  signedOut?: boolean | "split";
  noProject?: boolean;
  openError?: { code: number; message: string };
  activeRun?: { runId: string; status: string };
  ignoreCancel?: boolean;
  /** What the CLI writes to stderr before it exits at once. */
  crash?: string;
  /** What `session/load` replays, and how the latest run ended. */
  replay?: { role: "user" | "agent"; text: string; /** Not sent by this client. */ other?: boolean }[];
  lastRun?: { runId: string; status: string };
  /** What the active run says after `session/load`, and how it ends. Without a status it goes on. */
  follow?: { text: string; status?: string; failure?: { title: string; message: string } };
  /** The model of the chat can no longer be picked. */
  retiredModel?: boolean;
  /** A saved secret that the service repeats. */
  leak?: string;
}

/** Puts the fixture where the official install script puts the CLI, which is not on `PATH` here. */
export async function installHoplite(home: string, config: HopliteFixtureConfig = {}) {
  const bin = join(home, ".local", "bin");
  const state = join(home, "hoplite-cloud");
  await mkdir(bin, { recursive: true });
  await mkdir(state, { recursive: true });
  const script = join(state, "agent.mjs");
  const configure = (next: HopliteFixtureConfig) => writeFile(join(state, "config.json"), JSON.stringify(next));
  await writeFile(script, hopliteFixture);
  await writeFile(join(state, "wire.ndjson"), "");
  await configure(config);
  const command = join(bin, "hoplite");
  await writeFile(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(command, 0o755);
  return { command, configure, wire: join(state, "wire.ndjson"), env: { HOME: home, PATH: "/usr/bin:/bin" } };
}
