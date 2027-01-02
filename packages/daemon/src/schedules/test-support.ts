import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ScheduleSchema, type CreateScheduleRequest, type Schedule, type ScheduleRun } from "@gomsoon/protocol";
import { ScheduleService, type RunOutcome, type ScheduleRunner } from "./service.js";
import { createScheduleStore, type ScheduleStore } from "./store.js";

/** A chat runtime stand-in: the test decides when and how each prompt ends. */
export class FakeRunner implements ScheduleRunner {
  readonly prompts: { sessionId: string; runId: string; prompt: string }[] = [];
  readonly archived: string[] = [];
  /** `hold` leaves prompts open until `finish`; `hang` never even makes the chat. */
  mode: "succeed" | "hold" | "hang" = "succeed";
  chatError: string | null = null;
  private chats = 0;
  private readonly open = new Map<string, (outcome: RunOutcome) => void>();

  async createChat(_schedule: Schedule): Promise<string> {
    if (this.mode === "hang") return new Promise(() => undefined);
    if (this.chatError) throw new Error(this.chatError);
    this.chats += 1;
    return `chat-${this.chats}`;
  }

  runPrompt(sessionId: string, schedule: Schedule, runId: string): Promise<RunOutcome> {
    this.prompts.push({ sessionId, runId, prompt: schedule.prompt });
    if (this.mode === "succeed") return Promise.resolve({ status: "succeeded", error: null });
    return new Promise((resolve) => this.open.set(sessionId, resolve));
  }

  isOpen(sessionId: string): boolean {
    return this.open.has(sessionId);
  }

  finish(sessionId: string, outcome: RunOutcome = { status: "succeeded", error: null }): void {
    const resolve = this.open.get(sessionId);
    if (!resolve) throw new Error(`No open prompt for ${sessionId}`);
    this.open.delete(sessionId);
    resolve(outcome);
  }

  async archive(sessionId: string): Promise<void> {
    this.archived.push(sessionId);
  }

  interrupted?: (sessionId: string) => Promise<void>;
}

export interface Harness {
  readonly dir: string;
  readonly runner: FakeRunner;
  readonly finished: ScheduleRun[];
  /** Saving a schedule for which this returns true fails, as on a full disk. */
  failSave: ((schedule: Schedule) => boolean) | null;
  /** Why a schedule's folder or provider cannot be used now. */
  targetError: string | null;
  /** Makes whoever hears of run results throw. */
  failReport: boolean;
  service: ScheduleService;
  now(): Date;
  setNow(iso: string): void;
  /** Moves the clock and lets the scheduler look once, as after a sleep. */
  tickAt(iso: string): Promise<void>;
  /** Ticks every `stepMinutes` from the current time up to and including `until`. */
  runUntil(until: string, stepMinutes?: number): Promise<void>;
  /** The daemon goes away without a word and a new one starts on the same files. */
  restart(): Promise<void>;
  dispose(): Promise<void>;
}

function createMemoryScheduleStore(): ScheduleStore {
  const records = new Map<string, string>();
  return {
    async load() {
      return [...records.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, raw]) => ScheduleSchema.parse(JSON.parse(raw)));
    },
    async save(schedule) {
      records.set(schedule.id, JSON.stringify(schedule));
    },
    async remove(id) {
      records.delete(id);
    },
  };
}

export async function createHarness(
  start = "2026-12-24T00:00:00Z",
  options: { memory?: boolean } = {},
): Promise<Harness> {
  const dir = options.memory ? "" : await mkdtemp(path.join(tmpdir(), "gomsoon-schedules-"));
  const runner = new FakeRunner();
  const finished: ScheduleRun[] = [];
  let clock = Date.parse(start);
  const services: ScheduleService[] = [];
  const files = options.memory ? createMemoryScheduleStore() : createScheduleStore(dir);
  const store: ScheduleStore = {
    ...files,
    save: async (schedule) => {
      if (harness.failSave?.(schedule)) throw new Error("ENOSPC: no space left on device");
      await files.save(schedule);
    },
  };
  const boot = async (): Promise<ScheduleService> => {
    const service = new ScheduleService({
      store,
      runner,
      now: () => new Date(clock),
      checkTarget: async () => {
        if (harness.targetError) throw new Error(harness.targetError);
      },
      onRunFinished: (_schedule, run) => {
        if (harness.failReport) throw new Error("the listener is broken");
        finished.push(run);
      },
    });
    await service.load();
    services.push(service);
    return service;
  };

  const harness: Harness = {
    dir,
    runner,
    finished,
    failSave: null,
    targetError: null,
    failReport: false,
    service: undefined as unknown as ScheduleService,
    now: () => new Date(clock),
    setNow: (iso) => {
      clock = Date.parse(iso);
    },
    tickAt: async (iso) => {
      clock = Date.parse(iso);
      await harness.service.tick();
      await harness.service.settled();
    },
    runUntil: async (until, stepMinutes = 1) => {
      const end = Date.parse(until);
      while (clock < end) {
        clock = Math.min(end, clock + stepMinutes * 60_000);
        await harness.service.tick();
        await harness.service.settled();
      }
    },
    restart: async () => {
      // The old daemon is not closed: a crash gives it no chance to write anything.
      harness.service.abandon();
      harness.service = await boot();
    },
    dispose: async () => {
      for (const service of services) await service.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    },
  };
  harness.service = await boot();
  return harness;
}

export function scheduleRequest(
  overrides: Partial<CreateScheduleRequest> = {},
): CreateScheduleRequest {
  return {
    prompt: "Check the build",
    cwd: "/work/project",
    provider: "claude",
    cron: "0 9 * * *",
    timeZone: "UTC",
    ...overrides,
  };
}
