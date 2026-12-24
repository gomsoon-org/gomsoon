/** The `gomsoon` command: a thin client of the daemon on this computer. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";
import type {
  PluginList,
  PluginLogEntry,
  PluginSummary,
  PluginUpdateCheck,
  Schedule,
  ScheduleSummary,
} from "@gomsoon/protocol";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  error: (line: string) => void;
}

const USAGE = [
  "Usage:",
  "  gomsoon schedule list",
  "  gomsoon schedule run-once <id>",
  "  gomsoon plugin list",
  "  gomsoon plugin install <owner/repository | folder>",
  "  gomsoon plugin enable|disable|reload|remove|logs <id>",
  "  gomsoon plugin update <id> [--apply <commit>]",
].join("\n");
const STILL_WORKING = "Gomsoon is still working on this. Run `gomsoon plugin list` in a while.";
const NOT_RUNNING = "Gomsoon is not running. Open the app and try again.";

class CliError extends Error {}

/** Returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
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
        const { id, status, cron, timeZone, lastRun } = schedule;
        const last = lastRun
          ? `  (last run ${lastRun.status}${lastRun.error ? `: ${oneLine(lastRun.error)}` : ""})`
          : "";
        const fields = [id, status, cron, timeZone, title(schedule)].map(oneLine);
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
