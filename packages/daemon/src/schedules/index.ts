/** Saved prompts that run on a cron schedule, wired into the daemon. */
import { join } from "node:path";
import type { DaemonConfig } from "@gomsoon/protocol";
import type { AgentToolsService } from "../agent-tools/service.js";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { handleScheduleApi } from "./routes.js";
import { ChatScheduleRunner } from "./runner.js";
import { ScheduleService, type ScheduleServiceOptions } from "./service.js";
import { createScheduleStore } from "./store.js";
import { scheduleTools } from "./tools.js";

export interface SchedulesOptions {
  homeDir: string;
  providerSource?: (id: string) => string | undefined;
  chat: ChatRuntimeManager;
  workspaces: SessionImportService;
  getConfig: () => DaemonConfig;
  isShared?: (folder: string) => boolean;
  agentTools: AgentToolsService;
  onChange: () => void;
  /** Every run's result goes through here; notifications attach to it. */
  onRunFinished?: ScheduleServiceOptions["onRunFinished"];
  timing?: ScheduleTiming;
}

/** Lets tests move the clock and look more often. */
export interface ScheduleTiming {
  now?: () => Date;
  tickMs?: number;
  pollMs?: number;
}

type ApiRequest = Parameters<typeof handleScheduleApi> extends [unknown, ...infer Rest]
  ? Rest
  : never;

export function createSchedules(options: SchedulesOptions) {
  const { chat, workspaces, agentTools } = options;
  const runner = new ChatScheduleRunner({
    providerSource: options.providerSource,
    chat,
    workspaces,
    getConfig: options.getConfig,
    isShared: options.isShared,
    isAwaiting: (sessionId) => agentTools.isAwaiting(sessionId),
    stopWaiting: (sessionId) => agentTools.stopWaiting(sessionId),
    archive: (sessionId) => agentTools.archiveChat(sessionId),
    pollMs: options.timing?.pollMs,
  });
  const service = new ScheduleService({
    providerSource: options.providerSource,
    store: createScheduleStore(join(options.homeDir, "schedules")),
    runner,
    now: options.timing?.now,
    checkTarget: (schedule) => runner.checkTarget(schedule),
    onChange: options.onChange,
    onRunFinished: options.onRunFinished,
  });
  for (const tool of scheduleTools({ service, chat, workspaces })) {
    agentTools.registry.register(tool);
  }
  // The daemon takes requests before the schedules are read; they wait here until then.
  let markRead!: () => void;
  const read = new Promise<void>((resolve) => (markRead = resolve));
  return {
    service,
    async handleApi(...[method, pathname, readBody]: ApiRequest) {
      if (pathname.startsWith("/api/schedules")) await read;
      return handleScheduleApi(service, method, pathname, readBody);
    },
    onChatEvent: (event: ChatRuntimeEvent) => runner.onChatEvent(event),
    /** The folders of the schedules that would still run, or are running. */
    async folders(): Promise<string[]> {
      await read;
      return service.list().filter((s) => s.status === "active" || s.running).map((s) => s.cwd);
    },
    /**
     * Call once this daemon serves requests, and before agent reports are restored, so that no
     * report wakes the chat of a run the last daemon did not finish.
     */
    async start(): Promise<void> {
      try {
        await service.load();
      } finally {
        // Also when that failed: the scheduler tries again each time it looks at the clock.
        service.start(options.timing?.tickMs);
        markRead();
      }
    },
    /** Call before the chat runtime stops its turns, so that no run is recorded as ended. */
    close(): Promise<void> {
      markRead();
      runner.close();
      return service.close();
    },
  };
}
