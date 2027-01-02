/** The schedule tools agents get, next to the built-in ones. */
import {
  PermissionModeSchema,
  resolveSandboxMode,
  supportedMode,
  type ChatSessionProvider,
  type PermissionMode,
  type Schedule,
  type ScheduleSummary,
} from "@gomsoon/protocol";
import { clip } from "../agent-tools/notifications.js";
import {
  AgentToolError,
  exceedsMode,
  type AgentToolDefinition,
  type JsonSchema,
  type ToolContext,
} from "../agent-tools/registry.js";
import type { ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { ScheduleError, type ScheduleService } from "./service.js";

const MAX_TEXT_CHARS = 4_000;
const MAX_PROMPT_CHARS = 16_000;
const RUNS_SHOWN = 20;

const text = (description: string, values?: readonly string[]): JsonSchema => ({
  type: "string",
  description,
  ...(values ? { enum: [...values] } : {}),
});

const FIELDS: Record<string, JsonSchema> = {
  name: text("Short name"),
  prompt: text("What each run is asked to do. The run does not see this conversation"),
  cron: text("Five fields: minute hour day-of-month month day-of-week, for example 0 9 * * 1-5. Exclusive with at/after"),
  at: text("One-shot target ISO timestamp (with offset like 2027-01-05T15:30:00+11:00 or local time 2027-01-05T15:30 in timeZone). Exclusive with cron/after"),
  after: text("One-shot relative duration such as 30m, 2h, 1h30m, or 2d. Exclusive with cron/at"),
  timeZone: text("IANA time zone, for example Europe/Paris. Defaults to this computer's"),
  provider: text("Provider ID from list_providers. Defaults to yours"),
  model: text("Model ID. Leave out for the provider's default"),
  effort: text("Reasoning effort. Gemini takes none, and Antigravity only with a model"),
  mode: text("Access mode of the runs, at most your own. Defaults to yours. Only Codex has full", PermissionModeSchema.options),
  workspaceId: text("Workspace the runs work in. Defaults to yours"),
  maxRuns: { type: "integer", description: "End after this many runs" },
  endDate: text("Last date a scheduled run may fall on, as YYYY-MM-DD"),
  archiveOnFinish: {
    type: "boolean",
    description: "Remove each run's chat from the lists when it ends. Defaults to true",
  },
};
const ID = { scheduleId: text("ID of the schedule, as returned by list_schedules") };

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  required,
});

export interface ScheduleToolDeps {
  service: ScheduleService;
  chat: ChatRuntimeManager;
  workspaces: SessionImportService;
}

export function scheduleTools({
  service,
  chat,
  workspaces,
}: ScheduleToolDeps): AgentToolDefinition[] {
  const found = (args: Record<string, unknown>): Schedule => {
    try {
      return service.get(String(args["scheduleId"]));
    } catch (error) {
      throw asToolError(error);
    }
  };
  /** The mode the schedule will be saved with, for the card the user answers. */
  const savedMode = (provider: unknown, mode: unknown) =>
    supportedMode(provider as ChatSessionProvider, mode as PermissionMode);
  /** A schedule must not let an agent do later what it may not do now. */
  const checkCeiling = (mode: PermissionMode, context: ToolContext): void => {
    if (exceedsMode(mode, context.mode)) {
      throw new AgentToolError(
        `A schedule in ${mode} mode cannot be set up or started from a chat in ${context.mode} mode`,
      );
    }
  };
  const caller = (context: ToolContext) => {
    const state = chat.peekSession(context.callerSessionId);
    if (!state) throw new AgentToolError("Your chat was not found");
    return state;
  };
  const folderOf = (workspaceId: unknown): string => {
    const record = workspaces.getWorkspace(String(workspaceId));
    if (!record || record.archivedAt) {
      throw new AgentToolError(`Workspace not found: ${String(workspaceId)}`);
    }
    return record.cwd;
  };

  /** The request fields the arguments name. `""` and `0` clear an optional one. */
  const fields = (args: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const key of ["prompt", "cron", "at", "after", "timeZone", "provider", "mode", "archiveOnFinish"]) {
      if (args[key] !== undefined) out[key] = args[key];
    }
    for (const key of ["name", "model", "endDate"]) {
      if (args[key] !== undefined) out[key] = String(args[key]).trim() || null;
    }
    if (args["effort"] !== undefined) {
      out["reasoningEffort"] = String(args["effort"]).trim() || null;
    }
    if (args["maxRuns"] !== undefined) out["maxRuns"] = args["maxRuns"] || null;
    if (args["workspaceId"] !== undefined) out["cwd"] = folderOf(args["workspaceId"]);
    return out;
  };
  const call = async (work: () => Promise<Schedule>) => {
    try {
      return { schedule: view(await work()) };
    } catch (error) {
      throw asToolError(error);
    }
  };
  const about = (verb: string) => (args: Record<string, unknown>) => {
    const schedule = found(args);
    return {
      summary: `${verb} the schedule "${label(schedule)}" (${schedule.mode} mode)`,
      command: clip(schedule.prompt, MAX_TEXT_CHARS),
      cwd: schedule.cwd,
    };
  };

  return [
    {
      name: "list_schedules",
      description: "List the saved schedules: prompts that run on a cron schedule.",
      access: "read",
      inputSchema: object({}),
      handler: () => {
        try {
          return { schedules: service.list().map(view) };
        } catch (error) {
          throw asToolError(error);
        }
      },
    },
    {
      name: "get_schedule",
      description: "Get one schedule with its whole prompt and its latest runs.",
      access: "read",
      inputSchema: object(ID, ["scheduleId"]),
      handler: (args) => {
        const schedule = found(args);
        return {
          schedule: view(schedule),
          prompt: clip(schedule.prompt, MAX_PROMPT_CHARS),
          runs: schedule.runs
            .slice(-RUNS_SHOWN)
            .reverse()
            .map(({ sessionId, ...run }) => ({ ...run, agentId: sessionId })),
        };
      },
    },
    {
      name: "create_schedule",
      description:
        "Save a prompt that starts a new agent chat once (at or after) or on a recurring cron schedule. Pass exactly one of cron, at, or after. See list_providers for models and efforts.",
      inputSchema: object(FIELDS, ["prompt"]),
      check: (args, context) => {
        checkCeiling((args["mode"] as PermissionMode | undefined) ?? context.mode, context);
        fields(args);
        const callerSession = caller(context);
        const callerWs = workspaces?.getWorkspace?.(callerSession.workspaceId);
        if (
          resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode) === "workspace-write"
          && args["workspaceId"] !== undefined
          && String(args["workspaceId"]) !== callerSession.workspaceId
        ) {
          throw new AgentToolError("Sandboxed agents can only schedule runs in their own workspace.");
        }
      },
      preview: (args, context) => {
        const provider = String(args["provider"] ?? caller(context).provider);
        const mode = savedMode(provider, args["mode"] ?? context.mode);
        const when =
          args["at"] !== undefined
            ? `once at "${String(args["at"])}"`
            : args["after"] !== undefined
              ? `once after "${String(args["after"])}"`
              : `at "${String(args["cron"])}"`;
        return {
          summary: `Schedule a ${provider} agent in ${mode} mode ${when}`,
          command: clip(String(args["prompt"]), MAX_TEXT_CHARS),
          cwd: args["workspaceId"] ? folderOf(args["workspaceId"]) : caller(context).cwd,
        };
      },
      handler: (args, context) => {
        const callerSession = caller(context);
        const callerWs = workspaces.getWorkspace(callerSession.workspaceId);
        const callerSandbox = resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode);
        return call(() =>
          service.create({
            provider: callerSession.provider,
            mode: context.mode,
            cwd: callerSession.cwd,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            ...fields(args),
            ...(callerSandbox === "workspace-write" ? { sandboxMode: "workspace-write" as const } : {}),
          }),
        );
      },
    },
    {
      name: "update_schedule",
      description:
        'Change a schedule. Only what you pass changes; send "" or 0 to clear an optional setting.',
      inputSchema: object({ ...ID, ...FIELDS }, ["scheduleId"]),
      check: (args, context) => {
        const schedule = found(args);
        checkCeiling((args["mode"] as PermissionMode | undefined) ?? schedule.mode, context);
        fields(args);
        const callerSession = caller(context);
        const callerWs = workspaces?.getWorkspace?.(callerSession.workspaceId);
        if (resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          if (schedule.cwd !== callerSession.cwd) {
            throw new AgentToolError("Sandboxed agents can only update schedules in their own workspace.");
          }
          if (args["workspaceId"] !== undefined && String(args["workspaceId"]) !== callerSession.workspaceId) {
            throw new AgentToolError("Sandboxed agents can only target their own workspace.");
          }
        }
      },
      preview: (args) => {
        const { scheduleId: _, ...changes } = args;
        const schedule = found(args);
        const moved = args["workspaceId"] !== undefined;
        const mode = savedMode(args["provider"] ?? schedule.provider, args["mode"] ?? schedule.mode);
        return {
          summary: `Change the schedule "${label(schedule)}" (${mode} mode)`,
          command: clip(JSON.stringify(changes, null, 2), MAX_TEXT_CHARS),
          cwd: moved ? folderOf(args["workspaceId"]) : schedule.cwd,
        };
      },
      handler: (args, context) => {
        const callerSession = caller(context);
        const callerWs = workspaces.getWorkspace(callerSession.workspaceId);
        const callerSandbox = resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode);
        const patch = fields(args);
        return call(() =>
          service.update(
            String(args["scheduleId"]),
            callerSandbox === "workspace-write"
              ? { ...patch, sandboxMode: "workspace-write" as const }
              : patch,
            (mode) => checkCeiling(mode, context),
          ),
        );
      },
    },
    {
      name: "pause_schedule",
      description: "Stop a schedule from starting runs until it is resumed.",
      inputSchema: object(ID, ["scheduleId"]),
      check: (args) => void found(args),
      preview: about("Pause"),
      handler: (args) => call(() => service.pause(String(args["scheduleId"]))),
    },
    {
      name: "resume_schedule",
      description: "Let a paused schedule run again, from its next time.",
      inputSchema: object(ID, ["scheduleId"]),
      check: (args, context) => {
        const schedule = found(args);
        checkCeiling(schedule.mode, context);
        const callerSession = caller(context);
        const callerWs = workspaces?.getWorkspace?.(callerSession.workspaceId);
        if (resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          const targetWs = workspaces?.listWorkspaces?.().find((w) => w.cwd === schedule.cwd);
          if (resolveSandboxMode(schedule.sandboxMode, targetWs?.sandboxMode) !== "workspace-write") {
            throw new AgentToolError("Sandboxed agents cannot resume unsandboxed schedules.");
          }
        }
      },
      preview: about("Resume"),
      handler: (args, context) =>
        call(() =>
          service.resume(String(args["scheduleId"]), (mode) => checkCeiling(mode, context)),
        ),
    },
    {
      name: "run_schedule_once",
      description:
        "Start a run now, also when the schedule is paused. Returns at once; get_schedule shows the result.",
      inputSchema: object(ID, ["scheduleId"]),
      check: (args, context) => {
        const schedule = found(args);
        checkCeiling(schedule.mode, context);
        const callerSession = caller(context);
        const callerWs = workspaces?.getWorkspace?.(callerSession.workspaceId);
        if (resolveSandboxMode(callerSession.sandboxMode, callerWs?.sandboxMode) === "workspace-write") {
          const targetWs = workspaces?.listWorkspaces?.().find((w) => w.cwd === schedule.cwd);
          if (resolveSandboxMode(schedule.sandboxMode, targetWs?.sandboxMode) !== "workspace-write") {
            throw new AgentToolError("Sandboxed agents cannot run unsandboxed schedules.");
          }
        }
      },
      preview: about("Run"),
      handler: (args, context) =>
        call(() =>
          service.runOnce(String(args["scheduleId"]), (mode) => checkCeiling(mode, context)),
        ),
    },
    {
      name: "cancel_schedule",
      description: "Cancel an active or paused schedule and keep it in the ended list.",
      inputSchema: object(ID, ["scheduleId"]),
      check: (args) => void found(args),
      preview: about("Cancel"),
      handler: (args) => call(() => service.cancel(String(args["scheduleId"]))),
    },
    {
      name: "delete_schedule",
      description: "Delete a schedule and its run history. The chats it made are kept.",
      inputSchema: object(ID, ["scheduleId"]),
      check: (args) => void found(args),
      preview: about("Delete"),
      handler: async (args) => {
        try {
          await service.delete(String(args["scheduleId"]));
          return { deleted: true };
        } catch (error) {
          throw asToolError(error);
        }
      },
    },
  ];
}

const label = (schedule: Schedule) =>
  (schedule.name ?? schedule.prompt.split("\n", 1)[0]!).replace(/\s+/g, " ").slice(0, 60);

/** Without the prompt and the history, which `get_schedule` gives. Fields are named one by one. */
function view(schedule: Schedule | ScheduleSummary) {
  const { id, kind, name, cwd, provider, model, reasoningEffort, mode, cron, runAt, timeZone } = schedule;
  const { status, nextRunAt, runCount, maxRuns, endDate, archiveOnFinish } = schedule;
  return {
    ...{ id, kind, name, cwd, provider, model, effort: reasoningEffort, mode, cron, runAt, timeZone },
    ...{ status, nextRunAt, runCount, maxRuns, endDate, archiveOnFinish },
    lastRun: "runs" in schedule ? (schedule.runs.at(-1) ?? null) : schedule.lastRun,
    ...("running" in schedule ? { running: schedule.running } : {}),
  };
}

function asToolError(error: unknown): unknown {
  return error instanceof ScheduleError ? new AgentToolError(error.message) : error;
}
