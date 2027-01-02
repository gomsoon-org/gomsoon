/** The `gomsoon` command: a thin client of the daemon on this computer. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";
import type {
  ChatSessionState,
  PluginList,
  PluginLogEntry,
  PluginSummary,
  PluginUpdateCheck,
  ProviderCatalogSnapshot,
  Schedule,
  ScheduleSummary,
} from "@gomsoon/protocol";
import { runPluginDev } from "./plugin-dev.js";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  error: (line: string) => void;
  stdin?: () => Promise<string>;
  signal?: AbortSignal;
}

const USAGE = [
  "Usage:",
  "  gomsoon chat list [--json]",
  "  gomsoon chat inspect <id> [--json]",
  "  gomsoon chat run --workspace <id> --provider <provider> [--model <id>] [--effort <level>] [--mode <mode>] [--title <title>] [--prompt-stdin | <prompt>] [--json]",
  "  gomsoon chat archive <id> [--if-revision <n>] [--json]",
  "  gomsoon chat rename <id> <title> [--json]",
  "  gomsoon provider models [<provider>] [--json]",
  "  gomsoon schedule list",
  "  gomsoon schedule run-once <id>",
  "  gomsoon plugin list",
  "  gomsoon plugin install <owner/repository | folder>",
  "  gomsoon plugin enable|disable|reload|remove|logs <id>",
  "  gomsoon plugin dev <id>",
  "  gomsoon plugin update <id> [--apply <commit>]",
].join("\n");
const STILL_WORKING = "Gomsoon is still working on this. Run `gomsoon plugin list` in a while.";
const NOT_RUNNING = "Gomsoon is not running. Open the app and try again.";

class CliError extends Error {}

/** Returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  if (argv[0] === "chat") return runChatCli(argv.slice(1), io);
  if (argv[0] === "provider") return runProviderCli(argv.slice(1), io);
  if (argv[0] === "plugin") return runPluginCli(argv.slice(1), io);
  const [group, command, id, ...rest] = argv;
  const listing = command === "list" && id === undefined;
  const starting = command === "run-once" && id !== undefined && rest.length === 0;
  if (group !== "schedule" || (!listing && !starting)) {
    io.error(USAGE);
    return 2;
  }
  try {
    if (listing) {
      const { schedules } = await call<{ schedules: ScheduleSummary[] }>(io, "/api/schedules");
      if (!schedules.length) io.out("No schedules.");
      for (const schedule of schedules) {
        const { id, status, cron, runAt, timeZone, lastRun } = schedule;
        const timing = cron ?? (runAt ? `once:${runAt}` : "once");
        const last = lastRun
          ? `  (last run ${lastRun.status}${lastRun.error ? `: ${oneLine(lastRun.error)}` : ""})`
          : "";
        const fields = [id, status, timing, timeZone, title(schedule)].map(oneLine);
        io.out(fields.join("  ") + last);
      }
      return 0;
    }
    const { schedule } = await call<{ schedule: Schedule }>(
      io,
      `/api/schedules/${encodeURIComponent(id!)}/run`,
      "POST",
    );
    io.out(`Started "${title(schedule)}" (run ${schedule.runs.at(-1)!.id}).`);
    return 0;
  } catch (error) {
    io.error(oneLine(error instanceof CliError ? error.message : String(error)));
    return 1;
  }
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

function chatLine(session: ChatSessionState): string {
  return [session.sessionId, session.status, session.provider, session.title].map(oneLine).join("  ");
}

function modelLine(provider: string, model: { id: string; label: string }): string {
  return [provider, model.id, model.label].map(oneLine).join("  ");
}

const CHAT_RUN_VALUE_FLAGS: Record<string, string> = {
  "--workspace": "workspaceId",
  "--provider": "provider",
  "--model": "model",
  "--effort": "reasoningEffort",
  "--mode": "mode",
  "--title": "title",
};

async function runChatCreate(rest: string[], io: CliIo, usage: () => number): Promise<number> {
  const createBody: Record<string, unknown> = {};
  let promptStdin = false;
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--prompt-stdin") {
      promptStdin = true;
    } else if (arg in CHAT_RUN_VALUE_FLAGS) {
      const value = rest[i + 1];
      if (value === undefined) return usage();
      i += 1;
      createBody[CHAT_RUN_VALUE_FLAGS[arg]!] = value;
    } else if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    } else if (arg.startsWith("-")) {
      return usage();
    } else {
      positional.push(arg);
    }
  }
  if (!createBody["workspaceId"] || !createBody["provider"]) return usage();
  if (promptStdin && positional.length > 0) return usage();
  let prompt: string;
  if (promptStdin) {
    if (!io.stdin) return usage();
    prompt = (await io.stdin()).trim();
  } else {
    if (positional.length !== 1) return usage();
    prompt = positional[0]!.trim();
  }
  if (!prompt) return usage();

  const created = await call<{ session: ChatSessionState }>(
    io,
    "/api/chat/sessions",
    "POST",
    createBody,
  );
  const started = await call<{ session: ChatSessionState; turnId: string }>(
    io,
    `/api/chat/sessions/${encodeURIComponent(created.session.sessionId)}/turns`,
    "POST",
    { prompt },
  );
  if (json) {
    io.out(
      JSON.stringify({
        sessionId: started.session.sessionId,
        turnId: started.turnId,
        session: started.session,
      }),
    );
  } else {
    io.out([started.session.sessionId, started.turnId, started.session.title].map(oneLine).join("  "));
  }
  return 0;
}

async function runChatCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  const usage = () => {
    io.error(USAGE);
    return 2;
  };
  try {
    if (command === "run") return await runChatCreate(rest, io, usage);
    let archivePath = "archive";
    if (command === "archive" && rest.includes("--if-revision")) {
      const [, revision] = rest.splice(rest.indexOf("--if-revision"), 2);
      if (!revision || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) return usage();
      archivePath = `archive-if-idle?revision=${revision}`;
    }
    const parsed = parseJsonArgs(rest);
    if (!parsed) return usage();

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
      return 0;
    }

    if (command === "inspect") {
      if (parsed.positional.length !== 1) return usage();
      const { session } = await call<{ session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(parsed.positional[0]!)}`,
      );
      io.out(parsed.json ? JSON.stringify(session) : chatLine(session));
      return 0;
    }

    if (command === "archive") {
      if (parsed.positional.length !== 1) return usage();
      const { session } = await call<{ session: ChatSessionState }>(
        io,
        `/api/chat/sessions/${encodeURIComponent(parsed.positional[0]!)}/${archivePath}`,
        "POST",
      );
      io.out(parsed.json ? JSON.stringify(session) : `Archived ${oneLine(session.sessionId)}`);
      return 0;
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
      return 0;
    }

    return usage();
  } catch (error) {
    io.error(oneLine(error instanceof CliError ? error.message : String(error)));
    return 1;
  }
}

async function runProviderCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  const usage = () => {
    io.error(USAGE);
    return 2;
  };
  if (command !== "models") return usage();
  const parsed = parseJsonArgs(rest);
  if (!parsed || parsed.positional.length > 1) return usage();
  try {
    const { providers } = await call<{ providers: ProviderCatalogSnapshot[] }>(io, "/api/providers");
    const target = parsed.positional[0];
    if (target) {
      const found = providers.find((entry) => entry.provider === target);
      if (!found) throw new CliError(`Provider not found: ${target}`);
      if (parsed.json) io.out(JSON.stringify(found.models));
      else for (const model of found.models) io.out(modelLine(found.provider, model));
      return 0;
    }
    if (parsed.json) {
      io.out(JSON.stringify(providers));
    } else {
      for (const entry of providers) {
        for (const model of entry.models) io.out(modelLine(entry.provider, model));
      }
    }
    return 0;
  } catch (error) {
    io.error(oneLine(error instanceof CliError ? error.message : String(error)));
    return 1;
  }
}

async function runPluginCli(argv: string[], io: CliIo): Promise<number> {
  const [command, target, ...rest] = argv;
  const path = (suffix = "") => `/api/plugins/${encodeURIComponent(target!)}${suffix}`;
  const usage = () => {
    io.error(USAGE);
    return 2;
  };
  if (command === "list" ? target !== undefined : target === undefined) return usage();
  const applying = command === "update" && rest[0] === "--apply" && rest.length === 2;
  if (rest.length && !applying) return usage();
  try {
    switch (command) {
      case "list": {
        const list = await call<PluginList>(io, "/api/plugins");
        io.out(`Plugins are ${list.enabled ? "on" : "off"}.`);
        for (const plugin of list.plugins) io.out(pluginLine(plugin));
        if (!list.plugins.length) io.out("No plugins installed.");
        if (!list.agentTools && list.plugins.some((plugin) => plugin.tools.length)) {
          io.out("Agent tools are off in Gomsoon's settings, so agents do not get these tools.");
        }
        return 0;
      }
      case "install": {
        const { plugin } = await call<{ plugin: PluginSummary }>(io, "/api/plugins", "POST", {
          source: installSource(target!),
        });
        const from = plugin.source.kind === "folder" ? plugin.source.path : `github.com/${plugin.source.repository}`;
        io.out(`Installed ${pluginLine(plugin)}  from ${oneLine(from)}`);
        if (plugin.status === "off") io.out("Plugins are off. Turn them on in Gomsoon's settings.");
        return plugin.status === "failed" ? 1 : 0;
      }
      case "enable":
      case "disable":
      case "reload": {
        const { plugin } = await call<{ plugin: PluginSummary }>(io, path(`/${command}`), "POST");
        io.out(pluginLine(plugin));
        return plugin.status === "failed" ? 1 : 0;
      }
      case "dev":
        return await runPluginDev({
          id: target!,
          io,
          call: <T>(p: string, method?: string, body?: unknown) => call<T>(io, p, method, body),
        });
      case "remove":
        await call(io, path(), "DELETE");
        io.out(`Removed ${oneLine(target!)}.`);
        return 0;
      case "logs": {
        const { entries } = await call<{ entries: PluginLogEntry[] }>(io, path("/logs"));
        for (const entry of entries) io.out(`${entry.at} ${entry.stream} ${oneLine(entry.text)}`);
        return 0;
      }
      case "update": {
        if (applying) {
          const { plugin } = await call<{ plugin: PluginSummary }>(io, path("/update"), "POST", {
            commit: rest[1],
          });
          io.out(`Updated ${pluginLine(plugin)}`);
          return plugin.status === "failed" ? 1 : 0;
        }
        const { current, latest } = await call<PluginUpdateCheck>(io, path("/update-check"), "POST");
        const describe = (commit: PluginUpdateCheck["current"]) =>
          `${commit.commit.slice(0, 12)} ${oneLine(commit.subject).slice(0, 60)} (${commit.committedAt})`;
        io.out(`Installed: ${describe(current)}`);
        if (!latest) {
          io.out("This is the latest commit.");
          return 0;
        }
        io.out(`Latest:    ${describe(latest)}`);
        io.out(`To install it: gomsoon plugin update ${oneLine(target!)} --apply ${latest.commit}`);
        return 0;
      }
      default:
        return usage();
    }
  } catch (error) {
    io.error(oneLine(error instanceof CliError ? error.message : String(error)));
    return 1;
  }
}

/** A folder path in full, since the daemon does not share this shell's folder; else as typed. */
function installSource(target: string): string {
  if (/^\.\.?(\/|$)/.test(target)) return resolve(target);
  const written = isAbsolute(target) || /^(~\/|https:\/\/|github\.com\/)/.test(target);
  if (!written && existsSync(target)) {
    // `examples/word-count` would otherwise download someone's repository of that name.
    throw new CliError(
      `${target} is a folder here. Use ./${target} for the folder, or github.com/${target} for the repository.`,
    );
  }
  return target;
}

function pluginLine(plugin: PluginSummary): string {
  const status =
    plugin.status === "failed"
      ? `failed: ${plugin.error ?? ""}`
      : // While plugins are off, enable and disable must still show what they changed.
        plugin.status === "off" && !plugin.enabled
        ? "off, disabled"
        : plugin.status;
  const tools = plugin.tools.length ? `tools: ${plugin.tools.join(", ")}` : "";
  return [plugin.id, status, plugin.name, tools].map(oneLine).filter(Boolean).join("  ");
}

/** Keeps a schedule on one line, whatever its name or error holds. */
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
}

function title(schedule: { name: string | null; prompt: string }): string {
  return oneLine(schedule.name ?? schedule.prompt.split("\n", 1)[0]!).slice(0, 60);
}

async function call<T>(io: CliIo, path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${await port(io.env)}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  }).catch((error: unknown) => {
    // A long build outlasts how long fetch waits for an answer; the daemon carries on with it.
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    throw new CliError(cause === "UND_ERR_HEADERS_TIMEOUT" ? STILL_WORKING : NOT_RUNNING);
  });
  const answer = (await response.json().catch(() => ({}))) as { message?: string };
  if (!response.ok) throw new CliError(answer.message ?? `The daemon answered ${response.status}`);
  return answer as T;
}

/** The daemon writes the port it got next to its other files. */
async function port(env: NodeJS.ProcessEnv): Promise<number> {
  if (env["GOMSOON_PORT"]) return Number(env["GOMSOON_PORT"]);
  const home = env["GOMSOON_HOME"] || join(homedir(), ".gomsoon");
  try {
    const saved = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number };
    return saved.port;
  } catch {
    throw new CliError(NOT_RUNNING);
  }
}
