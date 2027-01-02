import { ChatSessionProviderSchema } from "./provider-id.js";
import { SandboxModeSchema } from "./sandbox.js";
/** Saved prompts that the daemon runs on a cron schedule. */
import { z } from "zod";

export const MAX_SCHEDULE_PROMPT_CHARS = 100_000;
/** How much of each prompt a list carries, so that a long list fits one relay frame. */
export const SCHEDULE_LIST_PROMPT_CHARS = 300;

export const ScheduleKindSchema = z.enum(["cron", "once"]);
export type ScheduleKind = z.infer<typeof ScheduleKindSchema>;

export const ScheduleStatusSchema = z.enum(["active", "paused", "completed", "canceled"]);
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

const commonScheduleFields = {
  name: z.string().trim().max(120).nullable(),
  prompt: z.string().trim().min(1, "A schedule needs a prompt").max(MAX_SCHEDULE_PROMPT_CHARS),
  /** Folder the chats work in. */
  cwd: z.string().trim().min(1, "A schedule needs a folder"),
  provider: ChatSessionProviderSchema,
  model: z.string().trim().min(1).nullable(),
  reasoningEffort: z.string().trim().min(1).nullable(),
  /** A provider that lacks the mode gets the closest one that allows no more. */
  mode: z.enum(["full", "auto", "review", "edits", "ask", "plan"]),
  /** Explicit OS write sandbox override; null inherits the workspace default. */
  sandboxMode: SandboxModeSchema.nullable(),
  /** IANA time zone the cron expression, local `at` time, and end date are read in. */
  timeZone: z.string().trim().min(1).max(64),
  maxRuns: z.number().int().positive().nullable(),
  /** Last local date a scheduled run may fall on. */
  endDate: calendarDate.nullable(),
  archiveOnFinish: z.boolean(),
  autoReview: z.boolean().default(false),
};

const timingRequestFields = {
  cron: z.string().trim().min(1).max(200).optional(),
  /** One-shot target timestamp (ISO 8601 with offset, or local ISO time in `timeZone`). */
  at: z.string().trim().min(1).max(64).optional(),
  /** One-shot relative duration such as `30m`, `2h`, or `1h30m`. */
  after: z.string().trim().min(1).max(64).optional(),
};

function countTimingSpecs(value: { cron?: string; at?: string; after?: string }): number {
  return Number(value.cron !== undefined) + Number(value.at !== undefined) + Number(value.after !== undefined);
}

export const CreateScheduleRequestSchema = z
  .object({
    ...commonScheduleFields,
    ...timingRequestFields,
    name: commonScheduleFields.name.default(null),
    model: commonScheduleFields.model.default(null),
    reasoningEffort: commonScheduleFields.reasoningEffort.default(null),
    /** Left out takes the one that suits a run nobody watches. */
    mode: commonScheduleFields.mode.optional(),
    sandboxMode: commonScheduleFields.sandboxMode.default(null),
    maxRuns: commonScheduleFields.maxRuns.default(null),
    endDate: commonScheduleFields.endDate.default(null),
    archiveOnFinish: commonScheduleFields.archiveOnFinish.default(true),
    autoReview: commonScheduleFields.autoReview.default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    const count = countTimingSpecs(value);
    if (count !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify exactly one of cron, at, or after",
      });
      return;
    }
    if (value.at !== undefined || value.after !== undefined) {
      if (value.maxRuns !== null && value.maxRuns !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["maxRuns"],
          message: "One-shot schedules always run once",
        });
      }
      if (value.endDate !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endDate"],
          message: "One-shot schedules do not take an end date",
        });
      }
    }
  });
export type CreateScheduleRequest = z.input<typeof CreateScheduleRequestSchema>;

export const UpdateScheduleRequestSchema = z
  .object({
    ...commonScheduleFields,
    ...timingRequestFields,
  })
  .partial()
  .strict()
  .superRefine((value, ctx) => {
    if (countTimingSpecs(value) > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Specify at most one of cron, at, or after",
      });
    }
  });
export type UpdateScheduleRequest = z.infer<typeof UpdateScheduleRequestSchema>;

export const ScheduleSchema = z
  .object({
    providerSource: z.string().length(64).optional(),
    id: z.string().regex(/^sch-[a-f0-9]{8,32}$/),
    kind: ScheduleKindSchema.default("cron"),
    ...commonScheduleFields,
    sandboxMode: commonScheduleFields.sandboxMode.optional(),
    cron: z.string().trim().min(1).max(200).nullable().default(null),
    /** Resolved ISO target time for one-shot schedules; null for recurring cron schedules. */
    runAt: z.string().nullable().default(null),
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
  })
  .superRefine((value, ctx) => {
    if (value.kind === "cron" && !value.cron) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cron"],
        message: "A recurring schedule needs a cron expression",
      });
    }
    if (value.kind === "once" && !value.runAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runAt"],
        message: "A one-shot schedule needs a target time",
      });
    }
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
