/** The `gomsoon` command: a thin client of the daemon on this computer. */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  PluginList,
  PluginLogEntry,
  PluginSummary,
  PluginUpdateCheck,
  ProviderCatalogSnapshot,
  Schedule,
  ScheduleSummary,
} from "@gomsoon/protocol";
import { CHAT_LINES, runChatCli } from "./chat.js";
import {
  call,
  CliError,
  emitError,
  emitUsage,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_TIMEOUT,
  EXIT_USAGE,
  hasGroupHelp,
  isHelpFlag,
  oneLine,
  type CliIo,
} from "./client.js";
import { runPluginDev } from "./plugin-dev.js";
import { runWorktreeCli, WORKTREE_LINES } from "./worktree.js";

export { EXIT_ERROR, EXIT_OK, EXIT_TIMEOUT, EXIT_USAGE, type CliIo };

const PROVIDER_LINES = ["  gomsoon provider models [<provider>] [--json]"];
const SCHEDULE_LINES = [
  "  gomsoon schedule list [--json]",
  "  gomsoon schedule run-once <id> [--json]",
];
const PLUGIN_LINES = [
  "  gomsoon plugin list [--json]",
  "  gomsoon plugin install <owner/repository | folder> [--json]",
  "  gomsoon plugin enable|disable|reload|remove|logs <id> [--json]",
  "  gomsoon plugin dev <id>",
  "  gomsoon plugin update <id> [--apply <commit>] [--json]",
];

const PROVIDER_USAGE = ["Usage:", ...PROVIDER_LINES].join("\n");
const SCHEDULE_USAGE = ["Usage:", ...SCHEDULE_LINES].join("\n");
const PLUGIN_USAGE = ["Usage:", ...PLUGIN_LINES].join("\n");

const USAGE = [
  "Usage:",
  ...CHAT_LINES,
  ...WORKTREE_LINES,
  ...PROVIDER_LINES,
  ...SCHEDULE_LINES,
  ...PLUGIN_LINES,
  "",
  "Exit codes: 0 ok, 1 error, 2 usage, 124 timeout",
].join("\n");

/** Returns the exit code: 0 done, 1 failed, 2 wrong usage, 124 timed out. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  if (argv.length === 1 && (isHelpFlag(argv[0]) || argv[0] === "help")) {
    io.out(USAGE);
    return EXIT_OK;
  }
  if (argv[0] === "chat") return runChatCli(argv.slice(1), io);
  if (argv[0] === "worktree") return runWorktreeCli(argv.slice(1), io);
  if (argv[0] === "provider") return runProviderCli(argv.slice(1), io);
  if (argv[0] === "plugin") return runPluginCli(argv.slice(1), io);
  if (argv[0] === "schedule") return runScheduleCli(argv.slice(1), io);
  return emitUsage(io, USAGE, argv);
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

function modelLine(provider: string, model: { id: string; label: string }): string {
  return [provider, model.id, model.label].map(oneLine).join("  ");
}

async function runProviderCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (hasGroupHelp(command, rest)) {
    io.out(PROVIDER_USAGE);
    return EXIT_OK;
  }
  const usage = () => emitUsage(io, PROVIDER_USAGE, rest);
  if (command !== "models") return usage();
  const parsed = parseJsonArgs(rest);
  if (!parsed || parsed.positional.length > 1) return usage();
  try {
    const { providers } = await call<{ providers: ProviderCatalogSnapshot[] }>(io, "/api/providers");
    const target = parsed.positional[0];
    if (target) {
      const found = providers.find((entry) => entry.provider === target);
      if (!found) throw new CliError(`Provider not found: ${target}`, { code: "provider_not_found" });
      if (parsed.json) io.out(JSON.stringify(found.models));
      else for (const model of found.models) io.out(modelLine(found.provider, model));
      return EXIT_OK;
    }
    if (parsed.json) {
      io.out(JSON.stringify(providers));
    } else {
      for (const entry of providers) {
        for (const model of entry.models) io.out(modelLine(entry.provider, model));
      }
    }
    return EXIT_OK;
  } catch (error) {
    return emitError(io, error, parsed.json);
  }
}

async function runScheduleCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (hasGroupHelp(command, rest)) {
    io.out(SCHEDULE_USAGE);
    return EXIT_OK;
  }
  const usage = () => emitUsage(io, SCHEDULE_USAGE, rest);
  const parsed = parseJsonArgs(rest);
  if (!parsed) return usage();
  const listing = command === "list" && parsed.positional.length === 0;
  const starting = command === "run-once" && parsed.positional.length === 1;
  if (!listing && !starting) return usage();
  try {
    if (listing) {
      const { schedules } = await call<{ schedules: ScheduleSummary[] }>(io, "/api/schedules");
      if (parsed.json) {
        io.out(JSON.stringify(schedules));
        return EXIT_OK;
      }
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
      return EXIT_OK;
    }
    const { schedule } = await call<{ schedule: Schedule }>(
      io,
      `/api/schedules/${encodeURIComponent(parsed.positional[0]!)}/run`,
      "POST",
    );
    if (parsed.json) {
      io.out(JSON.stringify(schedule));
    } else {
      io.out(`Started "${title(schedule)}" (run ${schedule.runs.at(-1)!.id}).`);
    }
    return EXIT_OK;
  } catch (error) {
    return emitError(io, error, parsed.json);
  }
}

async function runPluginCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rawRest] = argv;
  if (hasGroupHelp(command, rawRest)) {
    io.out(PLUGIN_USAGE);
    return EXIT_OK;
  }
  const usage = () => emitUsage(io, PLUGIN_USAGE, rawRest);
  let json = false;
  let applyCommit: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rawRest.length; i += 1) {
    const arg = rawRest[i]!;
    if (arg === "--json" && command !== "dev") {
      json = true;
    } else if (arg === "--apply" && command === "update") {
      const value = rawRest[i + 1];
      if (!value) return usage();
      i += 1;
      applyCommit = value;
    } else if (arg.startsWith("-")) {
      return usage();
    } else {
      positional.push(arg);
    }
  }
  const target = positional[0];
  if (command === "list" ? positional.length !== 0 : positional.length !== 1) return usage();
  const path = (suffix = "") => `/api/plugins/${encodeURIComponent(target!)}${suffix}`;
  try {
    switch (command) {
      case "list": {
        const list = await call<PluginList>(io, "/api/plugins");
        if (json) {
          io.out(JSON.stringify(list));
          return EXIT_OK;
        }
        io.out(`Plugins are ${list.enabled ? "on" : "off"}.`);
        for (const plugin of list.plugins) io.out(pluginLine(plugin));
        if (!list.plugins.length) io.out("No plugins installed.");
        if (!list.agentTools && list.plugins.some((plugin) => plugin.tools.length)) {
          io.out("Agent tools are off in Gomsoon's settings, so agents do not get these tools.");
        }
        return EXIT_OK;
      }
      case "install": {
        const { plugin } = await call<{ plugin: PluginSummary }>(io, "/api/plugins", "POST", {
          source: installSource(target!),
        });
        if (json) {
          io.out(JSON.stringify(plugin));
          return plugin.status === "failed" ? EXIT_ERROR : EXIT_OK;
        }
        const from = plugin.source.kind === "folder" ? plugin.source.path : `github.com/${plugin.source.repository}`;
        io.out(`Installed ${pluginLine(plugin)}  from ${oneLine(from)}`);
        if (plugin.status === "off") io.out("Plugins are off. Turn them on in Gomsoon's settings.");
        return plugin.status === "failed" ? EXIT_ERROR : EXIT_OK;
      }
      case "enable":
      case "disable":
      case "reload": {
        const { plugin } = await call<{ plugin: PluginSummary }>(io, path(`/${command}`), "POST");
        io.out(json ? JSON.stringify(plugin) : pluginLine(plugin));
        return plugin.status === "failed" ? EXIT_ERROR : EXIT_OK;
      }
      case "dev":
        return await runPluginDev({
          id: target!,
          io,
          call: <T>(p: string, method?: string, body?: unknown) => call<T>(io, p, method, body),
        });
      case "remove":
        await call(io, path(), "DELETE");
        io.out(json ? JSON.stringify({ removed: true, id: target! }) : `Removed ${oneLine(target!)}.`);
        return EXIT_OK;
      case "logs": {
        const { entries } = await call<{ entries: PluginLogEntry[] }>(io, path("/logs"));
        if (json) {
          io.out(JSON.stringify(entries));
        } else {
          for (const entry of entries) io.out(`${entry.at} ${entry.stream} ${oneLine(entry.text)}`);
        }
        return EXIT_OK;
      }
      case "update": {
        if (applyCommit) {
          const { plugin } = await call<{ plugin: PluginSummary }>(io, path("/update"), "POST", {
            commit: applyCommit,
          });
          io.out(json ? JSON.stringify(plugin) : `Updated ${pluginLine(plugin)}`);
          return plugin.status === "failed" ? EXIT_ERROR : EXIT_OK;
        }
        const check = await call<PluginUpdateCheck>(io, path("/update-check"), "POST");
        if (json) {
          io.out(JSON.stringify(check));
          return EXIT_OK;
        }
        const { current, latest } = check;
        const describe = (commit: PluginUpdateCheck["current"]) =>
          `${commit.commit.slice(0, 12)} ${oneLine(commit.subject).slice(0, 60)} (${commit.committedAt})`;
        io.out(`Installed: ${describe(current)}`);
        if (!latest) {
          io.out("This is the latest commit.");
          return EXIT_OK;
        }
        io.out(`Latest:    ${describe(latest)}`);
        io.out(`To install it: gomsoon plugin update ${oneLine(target!)} --apply ${latest.commit}`);
        return EXIT_OK;
      }
      default:
        return usage();
    }
  } catch (error) {
    return emitError(io, error, json);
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

function title(schedule: { name: string | null; prompt: string }): string {
  return oneLine(schedule.name ?? schedule.prompt.split("\n", 1)[0]!).slice(0, 60);
}
