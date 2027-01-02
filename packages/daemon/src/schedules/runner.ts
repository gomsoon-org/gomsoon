/**
 * Runs a schedule's prompt the way a chat message runs: the same access modes, permission
 * requests, account routing and quota waiting.
 *
 * A run lasts as long as its chat has work to do, which includes waiting for a quota reset, for
 * an answer to a permission request and for agents the chat started.
 */
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isBuiltinProvider, type DaemonConfig, type Schedule } from "@gomsoon/protocol";
import type { ChatRuntimeEvent, ChatRuntimeManager } from "../chat/chat-runtime.js";
import type { SessionImportService } from "../sessions/session-importer.js";
import { ScheduleError, type RunOutcome, type ScheduleRunner } from "./service.js";

const MAX_TITLE_CHARS = 160;

export interface ChatRunnerOptions {
  providerSource?: (id: string) => string | undefined;
  chat: ChatRuntimeManager;
  workspaces: SessionImportService;
  getConfig: () => DaemonConfig;
  /** Whether a folder is shared, so that no run of the host's own may start in it. */
  isShared?: (folder: string) => boolean;
  /** Whether the chat still waits to hear from agents it started. */
  isAwaiting: (sessionId: string) => boolean;
  /** Drops what the chat still waits to hear from agents it started. */
  stopWaiting: (sessionId: string) => Promise<unknown>;
  /** Removes a chat from the lists. */
  archive: (sessionId: string) => Promise<void>;
  /** How often a run in progress is looked at. */
  pollMs?: number;
}

interface Pending {
  resolve: (outcome: RunOutcome) => void;
  /** Looks in a row that found nothing left to do. */
  idle: number;
}

type TurnFinished = Extract<ChatRuntimeEvent, { type: "chat_turn_finished" }>;

export class ChatScheduleRunner implements ScheduleRunner {
  private readonly pending = new Map<string, Pending>();
  /** The latest turn of each chat with a run in progress; `null` until one ends. */
  private readonly turns = new Map<string, TurnFinished | null>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: ChatRunnerOptions) {}

  onChatEvent(event: ChatRuntimeEvent): void {
    if (event.type === "chat_turn_finished" && this.turns.has(event.sessionId)) {
      this.turns.set(event.sessionId, event);
    }
  }

  async checkTarget(schedule: Pick<Schedule, "cwd" | "provider" | "providerSource">): Promise<void> {
    if (!isAbsolute(schedule.cwd)) throw new ScheduleError("The folder path must be absolute");
    const folder = await stat(schedule.cwd).catch(() => null);
    if (!folder?.isDirectory()) throw new ScheduleError(`Folder not found: ${schedule.cwd}`);
    if (this.options.isShared?.(schedule.cwd)) {
      throw new ScheduleError("This folder is part of a shared project, where schedules cannot run yet");
    }
    const { provider, providerSource } = schedule;
    if (!isBuiltinProvider(provider) && (!providerSource || this.options.providerSource?.(provider) !== providerSource)) {
      throw new ScheduleError(`Provider '${provider}' is unavailable`);
    }
    if (this.options.getConfig().providers?.[provider]?.enabled === false) {
      throw new ScheduleError(`${provider} is turned off in Gomsoon`);
    }
  }

  async createChat(schedule: Schedule): Promise<string> {
    await this.checkTarget(schedule);
    const { workspace } = await this.options.workspaces.createWorkspace({ cwd: schedule.cwd });
    const firstLine = schedule.prompt.split("\n", 1)[0]!;
    const { sessionId } = await this.options.chat.createSession({
      workspaceId: workspace.id,
      provider: schedule.provider,
      title: (schedule.name ?? firstLine).trim().slice(0, MAX_TITLE_CHARS) || undefined,
      model: schedule.model ?? undefined,
      mode: schedule.mode,
      sandboxMode: schedule.sandboxMode ?? undefined,
    });
    return sessionId;
  }

  async runPrompt(sessionId: string, schedule: Schedule, runId: string): Promise<RunOutcome> {
    this.turns.set(sessionId, null);
    try {
      await this.options.chat.sendTurn(sessionId, {
        prompt: schedule.prompt,
        mode: schedule.mode,
        sandboxMode: schedule.sandboxMode ?? undefined,
        model: schedule.model ?? undefined,
        reasoningEffort: schedule.reasoningEffort ?? undefined,
        clientRequestId: `schedule-${runId}`,
      }, { autoReview: schedule.autoReview });
      return await new Promise<RunOutcome>((resolve) => {
        this.pending.set(sessionId, { resolve, idle: 0 });
        this.timer ??= setInterval(() => this.look(), this.options.pollMs ?? 500);
      });
    } finally {
      this.turns.delete(sessionId);
    }
  }

  async interrupted(sessionId: string): Promise<void> {
    await this.options.stopWaiting(sessionId);
    await this.options.chat.discardScheduledRecovery(sessionId);
  }

  async archive(sessionId: string): Promise<void> {
    // Someone is using the chat again, or the loop guard paused it for one-click resume, so it stays.
    if (this.options.chat.isBusy(sessionId)) return;
    const session = this.options.chat.peekSession(sessionId);
    if (!session || session.loopPause) return;
    await this.options.archive(sessionId);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * A chat counts as done after two looks in a row find it idle, so that the moment between one
   * turn and the next (an agent's report, a message replacing a quota wait) is not the end.
   */
  private look(): void {
    for (const [sessionId, run] of this.pending) {
      const archived = this.options.chat.isArchived(sessionId);
      const working =
        this.options.chat.isBusy(sessionId) || this.options.isAwaiting(sessionId);
      run.idle = working && !archived ? 0 : run.idle + 1;
      if (run.idle < 2) continue;
      this.pending.delete(sessionId);
      run.resolve(this.outcome(sessionId, archived));
    }
    if (this.pending.size === 0) this.close();
  }

  private outcome(sessionId: string, archived: boolean): RunOutcome {
    const turn = this.turns.get(sessionId);
    const failed = (error: string): RunOutcome => ({ status: "failed", error });
    if (turn?.status === "completed") return { status: "succeeded", error: null };
    if (archived) return failed("The chat was archived before the run finished");
    const session = this.options.chat.peekSession(sessionId);
    if (session?.loopPause) {
      return failed(
        `Paused by loop guard after ${session.loopPause.consecutiveFailures} identical failures of ${session.loopPause.toolName}`,
      );
    }
    if (turn?.status === "cancelled") return failed("The run was stopped");
    return failed(
      turn?.error ?? this.options.chat.peekSession(sessionId)?.error ?? "The agent did not answer",
    );
  }
}
