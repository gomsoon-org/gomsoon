/** `gomsoon chat` subcommands: list, inspect, run, send, steer, search, archive, rename. */
import type { ChatMessage, ChatSessionState, MessageResults, SearchOrder } from "@gomsoon/protocol";
import {
  call,
  CliError,
  combineSignals,
  emitError,
  emitUsage,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_TIMEOUT,
  hasFlagBeforeSeparator,
  hasGroupHelp,
  oneLine,
  parseDurationMs,
  type CliIo,
} from "./client.js";

export const CHAT_LINES = [
  "  gomsoon chat list [--json]",
  "  gomsoon chat inspect <id> [--json]",
  "  gomsoon chat run --workspace <id> --provider <provider> [--model <id>] [--effort <level>] [--mode <mode>] [--title <title>] [--wait] [--timeout <duration>] [--prompt-stdin | <prompt>] [--json]",
  "  gomsoon chat send <id> [--provider <provider>] [--model <id>] [--effort <level>] [--mode <mode>] [--behavior steer|queue] [--wait] [--timeout <duration>] [--prompt-stdin | <prompt>] [--json]",
  "  gomsoon chat send --workspace <id> --provider <provider> [--model <id>] [--effort <level>] [--mode <mode>] [--title <title>] [--wait] [--timeout <duration>] [--prompt-stdin | <prompt>] [--json]",
  "  gomsoon chat steer <id> [--wait] [--timeout <duration>] [--prompt-stdin | <prompt>] [--json]",
  "  gomsoon chat search <query> [--limit <n>] [--order relevance|newest|oldest] [--project <name>] [--json]",
  "  gomsoon chat archive <id> [--if-revision <n>] [--json]",
  "  gomsoon chat rename <id> <title> [--json]",
];

const CHAT_USAGE = ["Usage:", ...CHAT_LINES].join("\n");

const CHAT_CREATE_FLAGS: Record<string, string> = {
  "--workspace": "workspaceId",
  "--provider": "provider",
  "--model": "model",
  "--effort": "reasoningEffort",
  "--mode": "mode",
  "--title": "title",
};

const CHAT_SEND_FLAGS: Record<string, string> = {
  "--provider": "provider",
  "--model": "model",
  "--effort": "reasoningEffort",
  "--mode": "mode",
  "--behavior": "behavior",
};

const POLL_INTERVAL_MS = 200;

interface TurnResult {
  sessionId: string;
  turnId: string;
  session: ChatSessionState;
  response?: string | null;
}

interface ParsedTurnArgs {
  values: Record<string, string>;
  positional: string[];
  promptStdin: boolean;
  json: boolean;
  wait: boolean;
  timeoutMs?: number;
}

function chatLine(session: ChatSessionState): string {
  return [session.sessionId, session.status, session.provider, session.title].map(oneLine).join("  ");
}

function parseJsonArgs(argv: string[]): { json: boolean; positional: string[] } | null {
  let json = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) return null;
    else positional.push(arg);
  }
  return { json, positional };
}

function parseTurnArgs(rest: string[], valueFlagMap: Record<string, string>): ParsedTurnArgs | null {
  const values: Record<string, string> = {};
  const positional: string[] = [];
  let promptStdin = false;
  let json = false;
  let wait = false;
  let timeoutMs: number | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "--prompt-stdin") {
      promptStdin = true;
    } else if (arg === "--wait") {
      wait = true;
    } else if (arg === "--timeout") {
      const raw = rest[i + 1];
      if (!raw) return null;
      const parsed = parseDurationMs(raw);
      if (parsed === null) return null;
      i += 1;
      timeoutMs = parsed;
    } else if (arg in valueFlagMap) {
      const value = rest[i + 1];
      if (value === undefined) return null;
      if (arg === "--behavior" && value !== "steer" && value !== "queue") return null;
      i += 1;
      values[valueFlagMap[arg]!] = value;
    } else if (arg.startsWith("-")) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  if (timeoutMs !== undefined && !wait) return null;
  return { values, positional, promptStdin, json, wait, timeoutMs };
}

async function resolvePrompt(
  promptStdin: boolean,
  positionalPrompt: string | undefined,
  io: CliIo,
): Promise<string | null> {
  if (promptStdin) {
    if (positionalPrompt !== undefined || !io.stdin) return null;
    const text = (await io.stdin()).trim();
    return text || null;
  }
  if (positionalPrompt === undefined) return null;
  const text = positionalPrompt.trim();
  return text || null;
}

function isTurnComplete(session: ChatSessionState): boolean {
  if (session.status === "error") return true;
  if (session.status !== "idle") return false;
  if (session.queuePaused) return true;
  if (session.activeTurnId) return false;
  if (session.queue?.length) return false;
  if (session.pendingSteers?.length) return false;
  return true;
}

function findTurnAssistantMessage(session: ChatSessionState, baselineCount: number): ChatMessage | null {
  const start = Math.min(baselineCount, session.messages.length);
  for (let i = session.messages.length - 1; i >= start; i -= 1) {
    const msg = session.messages[i]!;
    if (msg.role === "assistant") return msg;
  }
  return null;
}

function isCancelledReply(msg: ChatMessage | null): boolean {
  if (!msg) return false;
  return Boolean(msg.interrupted) || msg.text.includes("[Turn stopped by user]");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function emitTurnResult(io: CliIo, result: TurnResult, waited: boolean, json: boolean): void {
  if (json) {
    io.out(
      JSON.stringify({
        sessionId: result.sessionId,
        turnId: result.turnId,
        status: result.session.status,
        ...(waited ? { response: result.response ?? null } : {}),
        session: result.session,
      }),
    );
    return;
  }
  if (waited && result.response) {
    io.out(result.response);
    return;
  }
  io.out([result.sessionId, result.turnId, result.session.title].map(oneLine).join("  "));
}

async function waitForTurn(
  io: CliIo,
  started: TurnResult,
  baselineMessageCount: number,
  deadline: number | undefined,
  timeoutSignal: AbortSignal | undefined,
): Promise<TurnResult> {
  let current = started.session;
  const combined = combineSignals(io.signal, timeoutSignal);

  while (!isTurnComplete(current)) {
    const remaining = deadline === undefined ? POLL_INTERVAL_MS : deadline - Date.now();
    if (deadline !== undefined && remaining <= 0) {
      throw new CliError("Timed out waiting for turn completion.", {
        code: "timeout",
        exitCode: EXIT_TIMEOUT,
        details: {
          sessionId: started.sessionId,
          turnId: started.turnId,
          status: current.status,
          session: current,
        },
      });
    }
    try {
      await sleep(Math.min(POLL_INTERVAL_MS, remaining), combined);
    } catch {
      if (timeoutSignal?.aborted) {
        throw new CliError("Timed out waiting for turn completion.", {
          code: "timeout",
          exitCode: EXIT_TIMEOUT,
          details: {
            sessionId: started.sessionId,
            turnId: started.turnId,
            status: current.status,
            session: current,
          },
        });
      }
      throw new CliError("Operation aborted.", { code: "aborted", exitCode: EXIT_ERROR });
    }
    try {
      const { session } = await call<{ session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(started.sessionId)}`,
        "GET",
        undefined,
        timeoutSignal,
      );
      current = session;
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT_TIMEOUT) {
        throw new CliError(error.message, {
          code: "timeout",
          exitCode: EXIT_TIMEOUT,
          details: {
            sessionId: started.sessionId,
            turnId: started.turnId,
            status: current.status,
            session: current,
          },
        });
      }
      throw error;
    }
  }

  const assistantMsg = findTurnAssistantMessage(current, baselineMessageCount);
  const response = assistantMsg ? assistantMsg.text : null;

  if (current.status === "error") {
    throw new CliError(current.error ?? "Turn failed.", {
      code: "turn_failed",
      exitCode: EXIT_ERROR,
      details: {
        sessionId: started.sessionId,
        turnId: started.turnId,
        status: current.status,
        response,
        session: current,
      },
    });
  }
  if (current.queuePaused) {
    throw new CliError("Queue paused before turn completed.", {
      code: "queue_paused",
      exitCode: EXIT_ERROR,
      details: {
        sessionId: started.sessionId,
        turnId: started.turnId,
        status: current.status,
        response,
        session: current,
      },
    });
  }
  if (isCancelledReply(assistantMsg)) {
    throw new CliError("Turn was cancelled.", {
      code: "turn_cancelled",
      exitCode: EXIT_ERROR,
      details: {
        sessionId: started.sessionId,
        turnId: started.turnId,
        status: "cancelled",
        response,
        session: current,
      },
    });
  }
  return { sessionId: started.sessionId, turnId: started.turnId, session: current, response };
}

async function finishTurn(
  io: CliIo,
  started: TurnResult,
  baselineMessageCount: number,
  options: { wait: boolean; json: boolean; deadline?: number; timeoutSignal?: AbortSignal },
): Promise<number> {
  if (options.wait) {
    const done = await waitForTurn(io, started, baselineMessageCount, options.deadline, options.timeoutSignal);
    emitTurnResult(io, done, true, options.json);
  } else {
    emitTurnResult(io, started, false, options.json);
  }
  return EXIT_OK;
}

function makeDeadline(timeoutMs?: number): {
  deadline?: number;
  timeoutSignal?: AbortSignal;
  cleanup: () => void;
} {
  if (timeoutMs === undefined) return { cleanup: () => undefined };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  return {
    deadline: Date.now() + timeoutMs,
    timeoutSignal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

async function runChatCreate(rest: string[], io: CliIo, usage: () => number): Promise<number> {
  const parsed = parseTurnArgs(rest, CHAT_CREATE_FLAGS);
  if (!parsed) return usage();
  if (!parsed.values["workspaceId"] || !parsed.values["provider"]) return usage();
  if (parsed.positional.length > 1) return usage();
  const prompt = await resolvePrompt(parsed.promptStdin, parsed.positional[0], io);
  if (!prompt) return usage();

  const { deadline, timeoutSignal, cleanup } = makeDeadline(parsed.timeoutMs);
  try {
    const created = await call<{ session: ChatSessionState }>(
      io,
      "/api/chat/sessions",
      "POST",
      parsed.values,
      timeoutSignal,
    );
    const started = await call<{ session: ChatSessionState; turnId: string }>(
      io,
      `/api/chat/sessions/${encodeURIComponent(created.session.sessionId)}/turns`,
      "POST",
      { prompt },
      timeoutSignal,
    );
    return await finishTurn(
      io,
      { sessionId: started.session.sessionId, turnId: started.turnId, session: started.session },
      0,
      { wait: parsed.wait, json: parsed.json, deadline, timeoutSignal },
    );
  } catch (error) {
    return emitError(io, error, parsed.json);
  } finally {
    cleanup();
  }
}

async function runChatSend(rest: string[], io: CliIo, usage: () => number): Promise<number> {
  if (hasFlagBeforeSeparator(rest, (arg) => arg === "--workspace")) {
    return runChatCreate(rest, io, usage);
  }
  const parsed = parseTurnArgs(rest, CHAT_SEND_FLAGS);
  if (!parsed || parsed.positional.length < 1 || parsed.positional.length > 2) return usage();
  const sessionId = parsed.positional[0]!;
  const prompt = await resolvePrompt(parsed.promptStdin, parsed.positional[1], io);
  if (!prompt) return usage();

  const { deadline, timeoutSignal, cleanup } = makeDeadline(parsed.timeoutMs);
  try {
    const started = await call<{ session: ChatSessionState; turnId: string }>(
      io,
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/turns`,
      "POST",
      { ...parsed.values, prompt },
      timeoutSignal,
    );
    // Assistant replies produced by this turn appear at or after the baseline index.
    const baselineCount =
      started.session.status === "idle" && isTurnComplete(started.session)
        ? 0
        : started.session.messages.length;
    return await finishTurn(
      io,
      { sessionId: started.session.sessionId, turnId: started.turnId, session: started.session },
      baselineCount,
      { wait: parsed.wait, json: parsed.json, deadline, timeoutSignal },
    );
  } catch (error) {
    return emitError(io, error, parsed.json);
  } finally {
    cleanup();
  }
}

async function runChatSteer(rest: string[], io: CliIo, usage: () => number): Promise<number> {
  const parsed = parseTurnArgs(rest, {});
  if (!parsed || parsed.positional.length < 1 || parsed.positional.length > 2) return usage();
  const sessionId = parsed.positional[0]!;
  const prompt = await resolvePrompt(parsed.promptStdin, parsed.positional[1], io);
  if (!prompt) return usage();

  const { deadline, timeoutSignal, cleanup } = makeDeadline(parsed.timeoutMs);
  try {
    const { session: before } = await call<{ session: ChatSessionState }>(
      io,
      `/api/chat/sessions/${encodeURIComponent(sessionId)}`,
      "GET",
      undefined,
      timeoutSignal,
    );
    if (before.status !== "running" && !before.activeTurnId) {
      throw new CliError(`Chat ${sessionId} has no active run to steer.`, {
        code: "no_active_run",
        exitCode: EXIT_ERROR,
        details: { sessionId, status: before.status },
      });
    }
    const started = await call<{ session: ChatSessionState; turnId: string }>(
      io,
      `/api/chat/sessions/${encodeURIComponent(sessionId)}/turns`,
      "POST",
      { prompt, behavior: "steer" },
      timeoutSignal,
    );
    return await finishTurn(
      io,
      { sessionId: started.session.sessionId, turnId: started.turnId, session: started.session },
      0,
      { wait: parsed.wait, json: parsed.json, deadline, timeoutSignal },
    );
  } catch (error) {
    return emitError(io, error, parsed.json);
  } finally {
    cleanup();
  }
}

async function runChatSearch(rest: string[], io: CliIo, usage: () => number): Promise<number> {
  let json = false;
  let limit: number | undefined;
  let order: SearchOrder | undefined;
  let project: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const raw = rest[i + 1];
      if (!raw || !/^\d+$/.test(raw)) return usage();
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) return usage();
      i += 1;
      limit = parsed;
    } else if (arg === "--order") {
      const raw = rest[i + 1];
      if (raw !== "relevance" && raw !== "newest" && raw !== "oldest") return usage();
      i += 1;
      order = raw;
    } else if (arg === "--project") {
      const raw = rest[i + 1];
      if (raw === undefined) return usage();
      i += 1;
      project = raw;
    } else if (arg.startsWith("-")) {
      return usage();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) return usage();
  const query = positional[0]!.trim();
  if (!query || query.length > 256) return usage();

  try {
    const body: Record<string, unknown> = { query };
    if (limit !== undefined) body["limit"] = limit;
    if (order !== undefined) body["order"] = order;
    if (project !== undefined) body["project"] = project;
    const result = await call<MessageResults>(io, "/api/chat/search", "POST", body);
    if (json) {
      io.out(JSON.stringify(result));
    } else if (!result.hits.length) {
      io.out("No matches.");
    } else {
      for (const hit of result.hits) {
        io.out([hit.sessionId, hit.role, hit.timestamp, oneLine(hit.text).slice(0, 120)].map(oneLine).join("  "));
      }
    }
    return EXIT_OK;
  } catch (error) {
    return emitError(io, error, json);
  }
}

export async function runChatCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (hasGroupHelp(command, rest)) {
    io.out(CHAT_USAGE);
    return EXIT_OK;
  }
  const usage = () => emitUsage(io, CHAT_USAGE, rest);
  if (command === "run") return runChatCreate(rest, io, usage);
  if (command === "send") return runChatSend(rest, io, usage);
  if (command === "steer") return runChatSteer(rest, io, usage);
  if (command === "search") return runChatSearch(rest, io, usage);

  let json = false;
  try {
    let archivePath = "archive";
    const remaining = [...rest];
    if (command === "archive" && remaining.includes("--if-revision")) {
      const [, revision] = remaining.splice(remaining.indexOf("--if-revision"), 2);
      if (!revision || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) return usage();
      archivePath = `archive-if-idle?revision=${revision}`;
    }
    const parsed = parseJsonArgs(remaining);
    if (!parsed) return usage();
    json = parsed.json;

    if (command === "list") {
      if (parsed.positional.length !== 0) return usage();
      const { sessions } = await call<{ sessions: ChatSessionState[] }>(io, "/api/chat/sessions");
      if (parsed.json) {
        io.out(JSON.stringify(sessions));
      } else if (!sessions.length) {
        io.out("No chats.");
      } else {
        for (const s of sessions) io.out(chatLine(s));
      }
      return EXIT_OK;
    }

    if (command === "inspect") {
      if (parsed.positional.length !== 1) return usage();
      const { session } = await call<{ session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(parsed.positional[0]!)}`,
      );
      io.out(parsed.json ? JSON.stringify(session) : chatLine(session));
      return EXIT_OK;
    }

    if (command === "archive") {
      if (parsed.positional.length !== 1) return usage();
      const { session } = await call<{ session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(parsed.positional[0]!)}/${archivePath}`,
        "POST",
      );
      io.out(parsed.json ? JSON.stringify(session) : `Archived ${oneLine(session.sessionId)}`);
      return EXIT_OK;
    }

    if (command === "rename") {
      if (parsed.positional.length !== 2) return usage();
      const [id, nextTitle] = parsed.positional as [string, string];
      const result = await call<{ renamed: boolean; session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(id)}/title`,
        "POST",
        { title: nextTitle },
      );
      io.out(
        parsed.json
          ? JSON.stringify(result)
          : [result.session.sessionId, result.session.title].map(oneLine).join("  "),
      );
      return EXIT_OK;
    }

    return usage();
  } catch (error) {
    return emitError(io, error, json);
  }
}
