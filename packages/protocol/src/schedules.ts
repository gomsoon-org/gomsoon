import { ChatSessionProviderSchema } from "./provider-id.js";
/** Saved prompts that the daemon runs on a cron schedule. */
import { z } from "zod";

export const MAX_SCHEDULE_PROMPT_CHARS = 100_000;
/** How much of each prompt a list carries, so that a long list fits one relay frame. */
export const SCHEDULE_LIST_PROMPT_CHARS = 300;

export const ScheduleStatusSchema = z.enum(["active", "paused", "completed"]);
export type ScheduleStatus = z.infer<typeof ScheduleStatusSchema>;

export const ScheduleRunStatusSchema = z.enum(["running", "succeeded", "failed"]);
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatusSchema>;

export const ScheduleRunSchema = z.object({
  id: z.string().min(1),
  /** `manual` runs come from "run once" and leave the next scheduled time alone. */
  trigger: z.enum(["schedule", "manual"]),
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: ScheduleRunStatusSchema,
  /** The chat this run started, once it exists. */
  sessionId: z.string().nullable(),
  error: z.string().nullable(),
});
export type ScheduleRun = z.infer<typeof ScheduleRunSchema>;

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31")
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
  }, "That date does not exist");

const scheduleFields = {
  name: z.string().trim().max(120).nullable(),
  prompt: z.string().trim().min(1, "A schedule needs a prompt").max(MAX_SCHEDULE_PROMPT_CHARS),
  /** Folder the chats work in. */
  cwd: z.string().trim().min(1, "A schedule needs a folder"),
  provider: ChatSessionProviderSchema,
  model: z.string().trim().min(1).nullable(),
  reasoningEffort: z.string().trim().min(1).nullable(),
  /** A provider that lacks the mode gets the closest one that allows no more. */
  mode: z.enum(["full", "auto", "review", "edits", "ask", "plan"]),
  cron: z.string().trim().min(1).max(200),
  /** IANA time zone the cron expression and the end date are read in. */
  timeZone: z.string().trim().min(1).max(64),
  maxRuns: z.number().int().positive().nullable(),
  /** Last local date a scheduled run may fall on. */
  endDate: calendarDate.nullable(),
  archiveOnFinish: z.boolean(),
};

export const CreateScheduleRequestSchema = z
  .object({
    ...scheduleFields,
    name: scheduleFields.name.default(null),
    model: scheduleFields.model.default(null),
    reasoningEffort: scheduleFields.reasoningEffort.default(null),
    /** Left out takes the one that suits a run nobody watches. */
    mode: scheduleFields.mode.optional(),
    maxRuns: scheduleFields.maxRuns.default(null),
    endDate: scheduleFields.endDate.default(null),
    archiveOnFinish: scheduleFields.archiveOnFinish.default(true),
  })
  .strict();
export type CreateScheduleRequest = z.input<typeof CreateScheduleRequestSchema>;

export const UpdateScheduleRequestSchema = z.object(scheduleFields).partial().strict();
export type UpdateScheduleRequest = z.infer<typeof UpdateScheduleRequestSchema>;

export const ScheduleSchema = z.object({
  providerSource: z.string().length(64).optional(),
  id: z.string().regex(/^sch-[a-f0-9]{8,32}$/),
  ...scheduleFields,
  status: ScheduleStatusSchema,
  nextRunAt: z.string().nullable(),
  /** `nextRunAt` has passed, and its run starts when the one going now ends. */
  runPending: z.boolean().default(false),
  /** Runs started so far, which the run limit counts. */
  runCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Oldest first. Only the latest ones are kept. */
  runs: z.array(ScheduleRunSchema),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

export type ScheduleSummary = Omit<Schedule, "runs"> & {
  lastRun: ScheduleRun | null;
  running: boolean;
};

export interface SchedulesUpdatedWsEvent {
  type: "schedules_updated";
}

/** Opening the Mac app at login, so that schedules run without anyone opening it. */
export const SetLoginItemRequestSchema = z.object({ openAtLogin: z.boolean() }).strict();
export interface LoginItemStatus {
  /** False for a daemon that runs without the Mac app. */
  supported: boolean;
  openAtLogin: boolean;
  /** macOS waits for the user to allow the item in System Settings. */
  needsApproval: boolean;
}
