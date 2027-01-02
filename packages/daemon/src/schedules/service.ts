/**
 * Keeps the saved schedules and starts their runs.
 *
 * A slot is claimed (the run recorded and the next time moved on) and written to disk before
 * anything is started, so a daemon that dies part way never runs that slot again. Every change
 * goes through one queue, and `tick` is the only thing that looks at the clock.
 */
import { randomUUID } from "node:crypto";
import {
  ACCESS_RANK,
  CreateScheduleRequestSchema,
  defaultScheduleMode,
  type PermissionMode,
  localDate,
  nextRunAfter,
  parseCron,
  parseDurationMs,
  resolveOneShotAt,
  type Schedule,
  SCHEDULE_LIST_PROMPT_CHARS,
  supportedMode,
  type ScheduleRun,
  type ScheduleSummary,
  UpdateScheduleRequestSchema,
  validateTimeZone,
} from "@gomsoon/protocol";
import type { ScheduleStore } from "./store.js";

const KEPT_RUNS = 200;
const MAX_ERROR_CHARS = 500;
const INTERRUPTED = "The daemon stopped before this run finished";

export interface RunOutcome {
  status: "succeeded" | "failed";
  error: string | null;
}

/** What a run needs from the chat runtime. */
export interface ScheduleRunner {
  /** Makes the chat the run happens in and returns its id. */
  createChat(schedule: Schedule): Promise<string>;
  /** Sends the prompt and resolves when the chat has nothing left to do for it. */
  runPrompt(sessionId: string, schedule: Schedule, runId: string): Promise<RunOutcome>;
  archive(sessionId: string): Promise<void>;
  /** An earlier daemon stopped during this run: nothing must wake its chat again. */
  interrupted?(sessionId: string): Promise<void>;
}

export interface ScheduleServiceOptions {
  store: ScheduleStore;
  runner: ScheduleRunner;
  now?: () => Date;
  /** Throws when a chat could not be started with these settings. */
  providerSource?: (id: string) => string | undefined;
  checkTarget?: (schedule: Schedule) => Promise<void>;
  /** Something a list of schedules shows has changed. */
  onChange?: () => void;
  /** A run ended. Notifications attach here. */
  onRunFinished?: (schedule: Schedule, run: ScheduleRun) => void;
}

export class ScheduleError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 | 503 = 400,
  ) {
    super(message);
    this.name = "ScheduleError";
  }
}

/** Throws when a schedule in this mode is beyond whoever asks. */
export type AllowMode = (mode: PermissionMode) => void;

export class ScheduleService {
  private readonly schedules = new Map<string, Schedule>();
  private readonly now: () => Date;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly launches = new Set<Promise<void>>();
  private readonly archives = new Set<Promise<void>>();
  /** Schedules whose latest state is in memory only, because saving it failed. */
  private readonly unsaved = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** The answer to every request while the saved schedules could not be read. */
  private unread: ScheduleError | null = null;

  constructor(private readonly options: ScheduleServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Reads the saved schedules and settles what an earlier daemon left behind. */
  load(): Promise<void> {
    return this.change(() => this.read());
  }

  private async read(): Promise<void> {
    const interrupted: { schedule: Schedule; run: ScheduleRun }[] = [];
    for (const saved of await this.readStore()) {
      // One schedule that cannot be settled must not keep the others from running.
      try {
        const now = this.now();
        const schedule = structuredClone(saved);
        this.checkTiming(schedule);
        const ended = schedule.runs.filter((run) => run.status === "running");
        for (const run of ended) {
          Object.assign(run, { status: "failed", error: INTERRUPTED, endedAt: now.toISOString() });
        }
        // Times that passed with no daemon are not made up. (A sleeping Mac keeps the daemon.)
        // A time already waiting behind a run passed with one, so it stays.
        if (
          schedule.status === "active" &&
          !schedule.runPending &&
          schedule.nextRunAt &&
          Date.parse(schedule.nextRunAt) <= now.getTime()
        ) {
          schedule.nextRunAt = this.nextSlot(schedule);
        }
        completeIfDone(schedule);
        this.schedules.set(schedule.id, schedule);
        const changed = JSON.stringify(schedule) !== JSON.stringify(saved);
        // Closing, so this is not saved: the next start finds the same runs and reports them.
        if (changed && this.closed) continue;
        interrupted.push(...ended.map((run) => ({ schedule, run })));
        if (changed) {
          this.unsaved.add(schedule.id);
          await this.write(schedule);
          this.unsaved.delete(schedule.id);
        }
      } catch (error) {
        console.warn(`[gomsoon] the schedule ${saved.id} could not be settled:`, error);
      }
    }
    // Only now is the list whole; until here, requests still get the error.
    this.unread = null;
    for (const { schedule, run } of interrupted) {
      if (run.sessionId) await this.interrupted(run.sessionId);
      if (run.sessionId && schedule.archiveOnFinish) await this.archive(run.sessionId);
      this.report(schedule, run);
    }
  }

  /** Until this works, nothing is listed or changed: an empty list would look like lost schedules. */
  private async readStore(): Promise<Schedule[]> {
    try {
      return await this.options.store.load();
    } catch (error) {
      // Whoever starts the service logs the reason.
      this.unread = new ScheduleError("Unable to load schedules", 503);
      throw error;
    }
  }

  start(intervalMs = 1000): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error) => {
        console.error("[gomsoon] the scheduler could not run:", error);
      });
    }, intervalMs);
  }

  /** Stops at once and writes nothing more; whatever is running is settled at the next start. */
  abandon(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.abandon();
    await this.queue.catch(() => undefined);
    await Promise.allSettled([...this.archives]);
  }

  /** Waits for the runs in progress. For tests. */
  async settled(): Promise<void> {
    while (this.launches.size) await Promise.all(this.launches);
    await this.queue.catch(() => undefined);
  }

  /**
   * Starts every run that is due. One run covers all the times that passed while the Mac slept
   * or while the schedule's last run was still going.
   */
  tick(): Promise<void> {
    return this.change(async () => {
      if (this.closed) return;
      if (this.unread) {
        // The failure was logged when it first happened.
        const failed = await this.read().then(
          () => false,
          () => true,
        );
        if (failed) return;
        this.options.onChange?.();
      }
      const now = this.now().getTime();
      await this.saveUnsaved();
      for (const current of [...this.schedules.values()]) {
        if (current.status !== "active" || !current.nextRunAt) continue;
        if (Date.parse(current.nextRunAt) > now) continue;
        // A claim that cannot be saved leaves the slot due, for the next look.
        try {
          if (!isRunning(current)) await this.claim(current, "schedule", current.nextRunAt);
          // Noted on disk, so that a restart does not take it for a time the daemon was off.
          else if (!current.runPending) await this.commit({ ...current, runPending: true });
        } catch (error) {
          console.error(`[gomsoon] the schedule ${current.id} could not be started:`, error);
        }
      }
    });
  }

  /** Whether the chat carries a run that has not ended. */
  isRunChat(sessionId: string): boolean {
    return [...this.schedules.values()].some((schedule) =>
      schedule.runs.some((run) => run.status === "running" && run.sessionId === sessionId),
    );
  }

  list(): ScheduleSummary[] {
    if (this.unread) throw this.unread;
    return [...this.schedules.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(summarize);
  }

  get(id: string): Schedule {
    return structuredClone(this.find(id));
  }

  create(request: unknown): Promise<Schedule> {
    return this.mutate(async () => {
      const input = parse(CreateScheduleRequestSchema, request);
      const { at, after, cron, ...rest } = input;
      const nowDate = this.now();
      const now = nowDate.toISOString();
      const isOnce = cron === undefined;
      let runAt: string | null = null;
      if (isOnce) {
        try {
          validateTimeZone(input.timeZone);
          const target =
            at !== undefined
              ? resolveOneShotAt(at, input.timeZone)
              : new Date(nowDate.getTime() + parseDurationMs(after!));
          if (target.getTime() <= nowDate.getTime()) {
            throw new ScheduleError("One-shot schedule time must be in the future");
          }
          runAt = target.toISOString();
        } catch (error) {
          if (error instanceof ScheduleError) throw error;
          throw new ScheduleError((error as Error).message);
        }
      }
      const schedule: Schedule = {
        ...rest,
        kind: isOnce ? "once" : "cron",
        cron: isOnce ? null : cron,
        runAt,
        maxRuns: isOnce ? 1 : rest.maxRuns,
        endDate: isOnce ? null : rest.endDate,
        name: input.name || null,
        providerSource: this.options.providerSource?.(input.provider),
        mode: supportedMode(
          input.provider,
          input.mode ?? defaultScheduleMode(input.provider),
        ),
        id: `sch-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        status: "active",
        nextRunAt: null,
        runPending: false,
        runCount: 0,
        createdAt: now,
        updatedAt: now,
        runs: [],
      };
      this.checkTiming(schedule);
      schedule.nextRunAt = this.nextSlot(schedule);
      if (!schedule.nextRunAt) throw new ScheduleError("This schedule would never run");
      await this.options.checkTarget?.(schedule);
      await this.commit(schedule);
      return structuredClone(schedule);
    });
  }

  /**
   * `allow` throws for a mode whoever asks may not use. It looks at the schedule as the change
   * finds it, which may be looser than when it was asked for.
   */
  update(id: string, request: unknown, allow?: AllowMode): Promise<Schedule> {
    return this.mutate(async () => {
      const input = parse(UpdateScheduleRequestSchema, request);
      const { at, after, cron, ...rest } = input;
      const current = this.unfinished(id);
      const nowDate = this.now();
      const schedule: Schedule = {
        ...structuredClone(current),
        ...rest,
        updatedAt: nowDate.toISOString(),
      };
      const setsOnce = at !== undefined || after !== undefined;
      const setsCron = cron !== undefined;
      if (setsOnce) {
        try {
          validateTimeZone(schedule.timeZone);
          const target =
            at !== undefined
              ? resolveOneShotAt(at, schedule.timeZone)
              : new Date(nowDate.getTime() + parseDurationMs(after!));
          if (target.getTime() <= nowDate.getTime()) {
            throw new ScheduleError("One-shot schedule time must be in the future");
          }
          const targetMaxRuns = current.kind === "cron" ? schedule.runCount + 1 : (current.maxRuns ?? 1);
          schedule.kind = "once";
          schedule.cron = null;
          schedule.runAt = target.toISOString();
          schedule.maxRuns = targetMaxRuns;
          schedule.endDate = null;
        } catch (error) {
          if (error instanceof ScheduleError) throw error;
          throw new ScheduleError((error as Error).message);
        }
      } else if (setsCron) {
        schedule.kind = "cron";
        schedule.cron = cron;
        schedule.runAt = null;
        if (current.kind === "once" && input.maxRuns === undefined) {
          schedule.maxRuns = null;
        }
      }
      if (schedule.kind === "once") {
        const expectedMax = schedule.maxRuns ?? 1;
        if (
          input.maxRuns !== undefined &&
          input.maxRuns !== null &&
          input.maxRuns !== expectedMax
        ) {
          throw new ScheduleError("One-shot schedules always run once");
        }
        if (input.endDate !== undefined && input.endDate !== null) {
          throw new ScheduleError("One-shot schedules do not take an end date");
        }
        schedule.maxRuns = expectedMax;
        schedule.endDate = null;
      }
      schedule.name = schedule.name || null;
      if (schedule.provider !== current.provider) {
        schedule.providerSource = this.options.providerSource?.(schedule.provider);
        // A model ID and an effort belong to one provider.
        if (input.model === undefined) schedule.model = null;
        if (input.reasoningEffort === undefined) schedule.reasoningEffort = null;
      }
      // An Antigravity model ID names its effort, which an older setting must not overrule.
      const newAgyModel = schedule.provider === "antigravity" && schedule.model !== current.model;
      if (newAgyModel && input.reasoningEffort === undefined) schedule.reasoningEffort = null;
      schedule.mode = supportedMode(schedule.provider, schedule.mode);
      allow?.(schedule.mode);
      this.checkTiming(schedule);
      const limited = schedule.maxRuns !== null && schedule.maxRuns !== current.maxRuns;
      if ((limited || setsOnce) && schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) {
        throw new ScheduleError(`This schedule already ran ${schedule.runCount} times`);
      }
      const retimed = (["kind", "cron", "runAt", "timeZone", "endDate", "maxRuns"] as const).some(
        (key) => schedule[key] !== current[key],
      );
      // A time that is due, or waiting behind the run going now, stays unless the new settings rule
      // it out. The scheduler may not have looked since it came due.
      const waiting =
        current.runPending ||
        (current.nextRunAt !== null && Date.parse(current.nextRunAt) <= nowDate.getTime());
      const stillOwed =
        waiting &&
        schedule.kind === current.kind &&
        schedule.cron === current.cron &&
        schedule.runAt === current.runAt &&
        schedule.timeZone === current.timeZone &&
        allows(schedule, current.nextRunAt!);
      if (stillOwed && isRunning(current)) schedule.runPending = true;
      if (retimed && schedule.status === "active" && !stillOwed) {
        schedule.runPending = false;
        schedule.nextRunAt = this.nextSlot(schedule);
        if (!schedule.nextRunAt) throw new ScheduleError("This schedule would never run again");
      }
      await this.options.checkTarget?.(schedule);
      await this.commit(schedule);
      return structuredClone(schedule);
    });
  }

  pause(id: string): Promise<Schedule> {
    return this.mutate(async () => {
      const schedule = this.unfinished(id);
      schedule.status = "paused";
      schedule.nextRunAt = null;
      schedule.runPending = false;
      return this.saveEdit(schedule);
    });
  }

  cancel(id: string): Promise<Schedule> {
    return this.mutate(async () => {
      const schedule = this.unfinished(id);
      schedule.status = "canceled";
      schedule.nextRunAt = null;
      schedule.runPending = false;
      return this.saveEdit(schedule);
    });
  }

  resume(id: string, allow?: AllowMode): Promise<Schedule> {
    return this.mutate(async () => {
      const schedule = this.unfinished(id);
      allow?.(schedule.mode);
      if (schedule.status === "active") return schedule;
      schedule.status = "active";
      schedule.nextRunAt = this.nextSlot(schedule);
      completeIfDone(schedule);
      return this.saveEdit(schedule);
    });
  }

  /** Starts a run now, paused or not, without moving the next scheduled time. */
  runOnce(id: string, allow?: AllowMode): Promise<Schedule> {
    return this.mutate(async () => {
      const current = this.unfinished(id);
      allow?.(current.mode);
      if (isRunning(current)) throw new ScheduleError("This schedule is already running", 409);
      // Said now, rather than as a run that fails just after "Started".
      await this.options.checkTarget?.(current);
      return structuredClone(await this.claim(current, "manual", this.now().toISOString()));
    });
  }

  delete(id: string): Promise<void> {
    return this.mutate(async () => {
      this.find(id);
      await this.options.store.remove(id);
      this.schedules.delete(id);
      this.unsaved.delete(id);
      this.options.onChange?.();
    });
  }

  private change<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** A change someone asked for. Refused while closing, when it could no longer be saved. */
  private mutate<T>(work: () => Promise<T>): Promise<T> {
    return this.change(async () => {
      if (this.closed) throw new ScheduleError("Gomsoon is shutting down", 409);
      if (this.unread) throw this.unread;
      return work();
    });
  }

  private find(id: string): Schedule {
    if (this.unread) throw this.unread;
    const schedule = this.schedules.get(id);
    if (!schedule) throw new ScheduleError("Schedule not found", 404);
    return schedule;
  }

  /** A copy of a schedule that can still change its state. */
  private unfinished(id: string): Schedule {
    const schedule = this.find(id);
    if (schedule.status === "completed" || schedule.status === "canceled") {
      throw new ScheduleError(`This schedule is already ${schedule.status}`, 409);
    }
    return structuredClone(schedule);
  }

  private async saveEdit(schedule: Schedule): Promise<Schedule> {
    schedule.updatedAt = this.now().toISOString();
    await this.commit(schedule);
    return structuredClone(schedule);
  }

  /** Writes first, so that memory never claims something the disk does not hold. */
  private async write(schedule: Schedule): Promise<void> {
    if (this.closed) return;
    await this.options.store.save(schedule);
  }

  private async commit(schedule: Schedule): Promise<void> {
    await this.write(schedule);
    this.unsaved.delete(schedule.id);
    this.schedules.set(schedule.id, schedule);
    this.options.onChange?.();
  }

  private async saveUnsaved(): Promise<void> {
    for (const id of this.unsaved) {
      try {
        await this.write(this.find(id));
        this.unsaved.delete(id);
      } catch {
        // Still no room or no permission; the failure was logged when it first happened.
      }
    }
  }

  /** Tells the listener, whose own trouble must not reach the scheduler. */
  private report(schedule: Schedule, run: ScheduleRun): void {
    try {
      this.options.onRunFinished?.(structuredClone(schedule), { ...run });
    } catch (error) {
      console.error("[gomsoon] a run result could not be passed on:", error);
    }
  }

  private checkTiming(schedule: Schedule): void {
    try {
      validateTimeZone(schedule.timeZone);
      if (schedule.kind === "once") {
        if (!schedule.runAt || Number.isNaN(Date.parse(schedule.runAt))) {
          throw new Error("A one-shot schedule needs a valid target time");
        }
      } else {
        if (!schedule.cron) throw new Error("A recurring schedule needs a cron expression");
        parseCron(schedule.cron);
      }
    } catch (error) {
      throw new ScheduleError((error as Error).message);
    }
  }

  /** The next scheduled time, or null when the limit or end date leaves none. */
  private nextSlot(schedule: Schedule): string | null {
    if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) return null;
    if (schedule.kind === "once") {
      if (!schedule.runAt) return null;
      const target = Date.parse(schedule.runAt);
      if (Number.isNaN(target) || target <= this.now().getTime()) return null;
      return schedule.runAt;
    }
    // Never a time that already ran, even if the clock was set back since.
    const latest = schedule.runs.reduce(
      (time, run) =>
        run.trigger === "schedule" ? Math.max(time, Date.parse(run.scheduledFor)) : time,
      this.now().getTime(),
    );
    const next = nextRunAfter(parseCron(schedule.cron!), schedule.timeZone, new Date(latest));
    if (!next) return null;
    if (schedule.endDate && localDate(next, schedule.timeZone) > schedule.endDate) return null;
    return next.toISOString();
  }

  /** Records the run, then starts it. */
  private async claim(
    current: Schedule,
    trigger: ScheduleRun["trigger"],
    scheduledFor: string,
  ): Promise<Schedule> {
    const schedule = structuredClone(current);
    const run: ScheduleRun = {
      id: randomUUID().replaceAll("-", ""),
      trigger,
      scheduledFor,
      startedAt: this.now().toISOString(),
      endedAt: null,
      status: "running",
      sessionId: null,
      error: null,
    };
    schedule.runs = [...schedule.runs, run].slice(-KEPT_RUNS);
    schedule.runCount += 1;
    if (trigger === "schedule") {
      schedule.nextRunAt = this.nextSlot(schedule);
      schedule.runPending = false;
    } else if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) {
      schedule.nextRunAt = null;
      schedule.runPending = false;
    }
    await this.commit(schedule);
    if (!this.closed) this.launch(schedule.id, run.id, schedule.mode);
    return schedule;
  }

  private launch(scheduleId: string, runId: string, mode: PermissionMode): void {
    const launched: Promise<void> = this.carryOut(scheduleId, runId, mode)
      .catch((error) => {
        console.error("[gomsoon] a scheduled run could not be recorded:", error);
      })
      .finally(() => this.launches.delete(launched));
    this.launches.add(launched);
  }

  private async carryOut(scheduleId: string, runId: string, mode: PermissionMode): Promise<void> {
    let sessionId: string | null = null;
    let outcome: RunOutcome;
    try {
      sessionId = await this.options.runner.createChat(noWider(this.get(scheduleId), mode));
      // The chat is on record before the prompt goes, so a crash cannot lose it.
      const recorded = await this.changeRun(scheduleId, runId, { sessionId });
      if (!recorded) {
        if (!this.closed) await this.archive(sessionId);
        return;
      }
      const prompted = noWider(recorded.schedule, mode);
      outcome = await this.options.runner.runPrompt(sessionId, prompted, runId);
    } catch (error) {
      outcome = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    const finished = await this.changeRun(scheduleId, runId, {
      status: outcome.status,
      error: outcome.error?.slice(0, MAX_ERROR_CHARS) ?? null,
      endedAt: this.now().toISOString(),
    });
    if (!finished || this.closed) return;
    if (sessionId && finished.schedule.archiveOnFinish) await this.archive(sessionId);
    if (!this.closed) this.report(finished.schedule, finished.run);
  }

  /** Changes one run. Null when the schedule is gone or the service is closed. */
  private changeRun(
    scheduleId: string,
    runId: string,
    patch: Partial<ScheduleRun>,
  ): Promise<{ schedule: Schedule; run: ScheduleRun } | null> {
    return this.change(async () => {
      const current = this.schedules.get(scheduleId);
      if (this.closed || !current) return null;
      const schedule = structuredClone(current);
      const run = schedule.runs.find((item) => item.id === runId);
      if (!run) return null;
      Object.assign(run, patch);
      completeIfDone(schedule);
      try {
        await this.commit(schedule);
      } catch (error) {
        if (!patch.status) throw error;
        // The run did end. Unless memory says so, this schedule never starts another one. It is
        // saved at a later look; a restart before that records the run as interrupted.
        console.error(`[gomsoon] the end of a run of ${scheduleId} could not be saved:`, error);
        this.unsaved.add(schedule.id);
        this.schedules.set(schedule.id, schedule);
        this.options.onChange?.();
      }
      return { schedule: structuredClone(schedule), run: { ...run } };
    });
  }

  private async interrupted(sessionId: string): Promise<void> {
    try {
      await this.options.runner.interrupted?.(sessionId);
    } catch (error) {
      console.warn("[gomsoon] could not stop a scheduled chat from waiting:", error);
    }
  }

  private archive(sessionId: string): Promise<void> {
    const task = (async () => {
      try {
        await this.options.runner.archive(sessionId);
      } catch (error) {
        console.warn("[gomsoon] could not archive a scheduled chat:", error);
      }
    })().finally(() => this.archives.delete(task));
    this.archives.add(task);
    return task;
  }
}

/** A schedule widened after a run started must not widen that run. */
function noWider(schedule: Schedule, started: PermissionMode): Schedule {
  return ACCESS_RANK[schedule.mode] > ACCESS_RANK[started] ? { ...schedule, mode: started } : schedule;
}

function isRunning(schedule: Schedule): boolean {
  return schedule.runs.some((run) => run.status === "running");
}

/** A schedule ends once its last run has: the limit is used up, or no time is left. */
function completeIfDone(schedule: Schedule): void {
  if (schedule.status === "completed" || schedule.status === "canceled" || isRunning(schedule)) return;
  const usedUp = schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns;
  if (usedUp || (schedule.status === "active" && !schedule.nextRunAt)) {
    schedule.status = "completed";
    schedule.nextRunAt = null;
    schedule.runPending = false;
  }
}

/** Whether the run limit and end date still leave room for a run at `time`. */
function allows(schedule: Schedule, time: string): boolean {
  if (schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) return false;
  return !schedule.endDate || localDate(new Date(time), schedule.timeZone) <= schedule.endDate;
}

function summarize(schedule: Schedule): ScheduleSummary {
  const { runs, prompt, ...rest } = schedule;
  return {
    ...rest,
    prompt: prompt.slice(0, SCHEDULE_LIST_PROMPT_CHARS),
    lastRun: runs.at(-1) ?? null,
    running: isRunning(schedule),
  };
}

interface Parser<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } };
}

function parse<T>(schema: Parser<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  throw new ScheduleError([issue.path.join("."), issue.message].filter(Boolean).join(": "));
}
