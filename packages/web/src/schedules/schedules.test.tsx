import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CreateScheduleRequestSchema,
  ScheduleSchema,
  accessModesFor,
  type ChatSessionState,
  type ProviderCatalogSnapshot,
  type Schedule,
  type ScheduleSummary,
  type WorkspaceRecord,
} from "@gomsoon/protocol";
import {
  effortLevels,
  folderChoices,
  initialForm,
  modelChoices,
  parseModelValue,
  pickModel,
  toRequest,
  toUpdate,
} from "./form-model";
import { ScheduleDetail, type ScheduleDetailProps } from "./ScheduleDetail";
import { ScheduleFormDialog } from "./ScheduleFormDialog";
import { filterSchedules, ScheduleList } from "./SchedulesScreen";
import { LoginItemDescription } from "../settings/LoginItemRow";

const NOW = new Date("2026-12-24T10:00:00Z");
const workspaces = [{ id: "w1", name: "website", cwd: "/work/website" }] as WorkspaceRecord[];
const model = (id: string, extra: object = {}) => ({
  id,
  label: id.toUpperCase(),
  provider: "claude" as const,
  isDefault: false,
  supportsReasoningEffort: false,
  reasoningLevels: [],
  ...extra,
});
const catalog = (
  provider: ProviderCatalogSnapshot["provider"],
  available: boolean,
  models = [model("haiku")],
): ProviderCatalogSnapshot => ({
  provider,
  enabled: true,
  available,
  binaryPath: null,
  models,
  discoveredAt: NOW.toISOString(),
  accessModes: accessModesFor(provider),
});
const catalogs = [
  catalog("claude", true, [
    model("haiku"),
    model("sonnet", {
      isDefault: true,
      supportsReasoningEffort: true,
      reasoningLevels: ["low", "high"],
    }),
  ]),
  catalog("codex", false),
];

it("uses custom providers for schedules and preserves removed providers", () => {
  const extra = [{ ...catalogs[0]!, provider: "custom-cli", accessModes: ["ask"] }];
  expect(initialForm(null, workspaces, extra)).toMatchObject({ provider: "custom-cli", mode: "ask" });
  const choices = modelChoices(extra, { provider: "old-cli", model: "retired" });
  expect(choices).toContainEqual({ value: "custom-cli|haiku", label: "custom-cli · HAIKU" });
  expect(choices).toContainEqual({ value: "old-cli|retired", label: "old-cli · retired" });
});

function schedule(over: Partial<Schedule> = {}): Schedule {
  return ScheduleSchema.parse({
    id: "sch-0123456789abcdef",
    name: "Morning summary",
    prompt: "Write the summary",
    cwd: "/work/website",
    provider: "claude",
    model: "haiku",
    reasoningEffort: null,
    mode: "plan",
    sandboxMode: null,
    cron: "0 9 * * *",
    timeZone: "UTC",
    maxRuns: null,
    endDate: null,
    archiveOnFinish: true,
    status: "active",
    nextRunAt: "2026-12-25T09:00:00.000Z",
    runCount: 1,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    runs: [],
    ...over,
  });
}

const run = (over: object = {}) => ({
  id: "r1",
  trigger: "schedule" as const,
  scheduledFor: "2026-12-24T09:00:00.000Z",
  startedAt: "2026-12-24T09:00:00.000Z",
  endedAt: "2026-12-24T09:02:00.000Z",
  status: "succeeded" as const,
  sessionId: "s1",
  error: null,
  ...over,
});

function detail(over: Partial<ScheduleDetailProps> = {}) {
  return (
    <ScheduleDetail
      schedule={schedule()}
      now={NOW}
      busy={false}
      error={null}
      workspaces={workspaces}
      catalogs={catalogs}
      chats={{}}
      onAction={() => undefined}
      onEdit={() => undefined}
      onDelete={() => undefined}
      onOpenChat={() => undefined}
      {...over}
    />
  );
}

describe("a schedule's details", () => {
  it("shows its timing, settings and latest run first", () => {
    const html = renderToStaticMarkup(
      detail({
        schedule: schedule({
          runs: [
            run(),
            run({ id: "r2", status: "failed", sessionId: null, error: "Folder not found" }),
          ],
        }),
      }),
    );
    expect(html).toContain("Every day at 09:00 · next Tomorrow 09:00");
    expect(html).toContain("<li>website</li>");
    expect(html).toContain("<li>Claude Code · HAIKU</li>");
    expect(html).toContain("<li>Permissions: Plan</li>");
    expect(html).toContain("Archive chat when finished");
    expect(html.indexOf("Folder not found")).toBeLessThan(html.indexOf(">Succeeded<"));
    expect(html.match(/Open chat →/g)).toHaveLength(1);
  });

  it("folds a long prompt and says how long it is", () => {
    const html = renderToStaticMarkup(
      detail({ schedule: schedule({ prompt: `${"a".repeat(3000)}END` }) }),
    );
    expect(html).not.toContain("END");
    expect(html).toContain("Show all (3,003 characters)");
  });

  it("says what a running run is waiting for", () => {
    const running = schedule({ runs: [run({ status: "running", endedAt: null })] });
    const chat = (over: object) =>
      ({ s1: { status: "running", pendingPermissions: [], ...over } }) as unknown as Record<
        string,
        ChatSessionState
      >;
    const show = (chats: Record<string, ChatSessionState>) =>
      renderToStaticMarkup(detail({ schedule: running, chats }));
    expect(show(chat({ status: "waiting_permission" }))).toContain("waiting for your answer");
    expect(show(chat({ quotaWait: {} }))).toContain("waiting for quota");
    // A paired device gets the status only; `quotaWait` stays on the Mac.
    expect(show(chat({ status: "waiting_for_quota" }))).toContain("waiting for quota");
    expect(show(chat({}))).not.toContain("waiting for");
    expect(show(chat({}))).toContain("Running");
  });

  it("offers run once on a paused schedule and only delete on an ended one", () => {
    const names = (over: Partial<Schedule>) =>
      [
        ...renderToStaticMarkup(detail({ schedule: schedule(over) })).matchAll(
          /<button[^>]*class="gm-(?:primary|ghost)-btn"[^>]*>([^<]*)<\/button>/g,
        ),
      ].map((match) => match[1]);
    expect(renderToStaticMarkup(detail({ schedule: schedule({ status: "paused" }) }))).toContain(
      "Every day at 09:00 · paused",
    );
    expect(names({})).toEqual(["Run now", "Pause", "Edit", "Delete"]);
    expect(names({ status: "paused", nextRunAt: null })).toEqual([
      "Run now",
      "Resume",
      "Edit",
      "Delete",
    ]);
    expect(names({ status: "completed", nextRunAt: null })).toEqual(["Delete"]);
  });

  it("does not offer a second run while one is going", () => {
    const html = renderToStaticMarkup(
      detail({ schedule: schedule({ runs: [run({ status: "running", endedAt: null })] }) }),
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Run now<\/button>/);
  });
});

/** The first button of a tree made by a component that uses no hooks. */
function rowButton(node: ReactNode): ReactElement<{ onClick: () => void }> | null {
  if (Array.isArray(node)) return node.map(rowButton).find(Boolean) ?? null;
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  if (node.type === "button") return node as ReactElement<{ onClick: () => void }>;
  return rowButton(node.props.children);
}

describe("the list of schedules", () => {
  const summary = (over: object): ScheduleSummary => ({
    ...schedule(),
    lastRun: null,
    running: false,
    ...over,
  });

  const rowOf = (over: object, chats: Record<string, ChatSessionState> = {}) =>
    renderToStaticMarkup(
      <ScheduleList
        schedules={[summary(over)]}
        chats={chats}
        shownId={null}
        now={NOW}
        onOpen={() => undefined}
      />,
    );
  const chats = (over: object) =>
    ({ s1: { status: "running", pendingPermissions: [], ...over } }) as unknown as Record<
      string,
      ChatSessionState
    >;

  it("adds a line about a failed last run and keeps the schedule shown as active", () => {
    const html = rowOf({ lastRun: run({ status: "failed", error: "Folder not found" }) });
    expect(html).toContain('<span class="sch-row-note failed">Last run failed: Folder not found</span>');
    expect(html).toContain(">Active</span>");
    expect(rowOf({ status: "paused", lastRun: run({ status: "failed", error: null }) })).toContain(
      ">Last run failed</span>",
    );
  });

  it("says when the run going now is stopped at something", () => {
    const going = { running: true, lastRun: run({ status: "running", endedAt: null }) };
    expect(rowOf(going, chats({ status: "waiting_permission" }))).toContain(
      '<span class="sch-row-note waiting">Waiting for your answer</span>',
    );
    expect(rowOf(going, chats({ quotaWait: {} }))).toContain(">Waiting for quota</span>");
    expect(rowOf(going, chats({}))).not.toContain("sch-row-note");
  });

  it("adds no line when the last run went well or there is none", () => {
    expect(rowOf({ lastRun: run() })).not.toContain("sch-row-note");
    expect(rowOf({})).not.toContain("sch-row-note");
  });

  it("keeps ended schedules apart", () => {
    const all = [
      summary({ id: "sch-aaaaaaaa" }),
      summary({ id: "sch-bbbbbbbb", status: "paused" }),
      summary({ id: "sch-cccccccc", status: "completed" }),
    ];
    expect(filterSchedules(all, "active").map((s) => s.id)).toEqual([
      "sch-aaaaaaaa",
      "sch-bbbbbbbb",
    ]);
    expect(filterSchedules(all, "ended").map((s) => s.id)).toEqual(["sch-cccccccc"]);
  });

  it("names an unnamed schedule after its prompt and opens it on a tap", () => {
    const onOpen = vi.fn();
    const tree = (
      <ScheduleList
        schedules={[summary({ name: null, prompt: "Sort the inbox\nthen report" })]}
        chats={{}}
        shownId={null}
        now={NOW}
        onOpen={onOpen}
      />
    );
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("<b>Sort the inbox</b>");
    expect(html).toContain("Next: Tomorrow 09:00");
    rowButton(ScheduleList(tree.props))!.props.onClick();
    expect(onOpen).toHaveBeenCalledWith("sch-0123456789abcdef");
  });
});

describe("the schedule form", () => {
  it("starts a new schedule from the first project and provider that can run", () => {
    const form = initialForm(null, workspaces, [catalog("codex", true)], "Australia/Melbourne");
    expect(form).toMatchObject({
      cwd: "/work/website",
      provider: "codex",
      mode: "review",
      timeZone: "Australia/Melbourne",
      archiveOnFinish: true,
    });
  });

  it("sends a request the daemon accepts, with empty fields as none", () => {
    const form = { ...initialForm(null, workspaces, catalogs, "UTC"), prompt: "  Do it  " };
    const request = toRequest(form);
    expect(request).toMatchObject({
      name: null,
      prompt: "Do it",
      model: null,
      reasoningEffort: null,
      endDate: null,
      maxRuns: null,
    });
    expect(CreateScheduleRequestSchema.safeParse(request).success).toBe(true);
  });

  it("keeps every setting of a schedule it edits", () => {
    const saved = schedule({
      mode: "auto",
      sandboxMode: "workspace-write",
      reasoningEffort: "low",
      maxRuns: 2,
      endDate: "2026-12-31",
      archiveOnFinish: false,
      cron: "15 6 27,30 12 *",
    });
    const request = toRequest(initialForm(saved, workspaces, catalogs));
    for (const [key, value] of Object.entries(request)) {
      expect(value, key).toEqual(saved[key as keyof Schedule]);
    }
  });

  it("offers usable providers, and keeps the current one when it is not", () => {
    const values = (provider: "claude" | "codex", current: string) =>
      modelChoices(catalogs, { provider, model: current }).map((c) => c.value);
    expect(values("claude", "")).toEqual(["claude|", "claude|haiku", "claude|sonnet"]);
    expect(values("codex", "old-model")).toEqual([
      "claude|",
      "claude|haiku",
      "claude|sonnet",
      "codex|",
      "codex|haiku",
      "codex|old-model",
    ]);
    expect(parseModelValue("codex|a|b")).toEqual({ provider: "codex", model: "a|b" });
  });

  it("lists Antigravity's models one for each effort, as the composer does", () => {
    const agy = catalog("antigravity", true, [
      model("flash", { isDefault: true, supportsReasoningEffort: true, reasoningLevels: ["low", "high"] }),
    ]);
    expect(
      modelChoices([agy], { provider: "antigravity", model: "" }).map((c) => c.value),
    ).toEqual(["antigravity|", "antigravity|flash-low", "antigravity|flash-high"]);
    // An effort has no effect without a model ID, so the default model offers none.
    expect(effortLevels([agy], { provider: "antigravity", model: "", reasoningEffort: "" })).toEqual(
      [],
    );
  });

  it("sends everything the form shows when it widens the access mode", () => {
    const start = initialForm(schedule({ cron: "0 9 * * *", mode: "auto" }), workspaces, catalogs);
    // An agent may rewrite the prompt while the form is open. Only what the user saw may run wider.
    const widened = { ...start, mode: "full" as const };
    expect(toUpdate(start, widened)).toEqual(toRequest(widened));
    expect(toUpdate(start, { ...start, mode: "ask" })).toEqual({ mode: "ask" });
  });

  it("sends only what the form changed, so that other edits stay", () => {
    const start = initialForm(schedule({ cron: "0 9 * * *", mode: "plan" }), workspaces, catalogs);
    expect(toUpdate(start, start)).toEqual({});
    expect(toUpdate(start, { ...start, name: "Evening summary" })).toEqual({
      name: "Evening summary",
    });
    // A model and an effort belong to their provider, so the three travel together.
    expect(toUpdate(start, { ...start, model: "sonnet" })).toEqual({
      provider: "claude",
      model: "sonnet",
      reasoningEffort: null,
    });
  });

  it("drops the effort when an Antigravity model is picked, as its ID names one", () => {
    const saved = schedule({ provider: "antigravity", model: "flash", reasoningEffort: "high" });
    const form = initialForm(saved, workspaces, catalogs);
    expect(pickModel(form, "antigravity|flash-low", catalogs)).toEqual({
      provider: "antigravity",
      model: "flash-low",
      reasoningEffort: "",
    });
    const claude = initialForm(schedule({ reasoningEffort: "high" }), workspaces, catalogs);
    expect(pickModel(claude, "claude|sonnet", catalogs).reasoningEffort).toBe("high");
    expect(pickModel(claude, "codex|gpt", catalogs).reasoningEffort).toBe("");
    // An effort the new model lacks goes back to that model's own.
    expect(pickModel({ ...claude, reasoningEffort: "impossible" }, "claude|sonnet", catalogs).reasoningEffort).toBe("");
  });

  it("offers the effort levels of the chosen model, or of the default one", () => {
    const levels = (id: string, reasoningEffort = "") =>
      effortLevels(catalogs, { provider: "claude", model: id, reasoningEffort });
    expect(levels("")).toEqual(["low", "high"]);
    expect(levels("haiku")).toEqual([]);
    expect(levels("haiku", "max")).toEqual(["max"]);
  });

  it("offers a folder that is no project, so that editing does not move a schedule", () => {
    expect(folderChoices(workspaces, "/elsewhere").map((c) => c.value)).toEqual([
      "/work/website",
      "/elsewhere",
    ]);
  });
});

describe("opening at login", () => {
  const text = (over: object) =>
    renderToStaticMarkup(
      <LoginItemDescription
        status={{ supported: true, openAtLogin: true, needsApproval: false, ...over }}
      />,
    );

  it("says what quitting does, and what is left to do on the Mac", () => {
    expect(text({})).toContain("Quitting the app (⌘Q) stops them");
    expect(text({})).not.toContain("System Settings");
    expect(text({ needsApproval: true })).toContain("System Settings → General → Login Items");
    expect(text({ supported: false })).toContain("Available in the installed Mac app.");
  });
});

describe("full access in the schedule form", () => {
  const form = (provider: "codex" | "claude", mode: Schedule["mode"]) =>
    renderToStaticMarkup(
      <ScheduleFormDialog
        schedule={schedule({ provider, mode, model: null })}
        workspaces={workspaces}
        catalogs={catalogs}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );

  it("is offered for Codex only, and says what it does", () => {
    expect(form("codex", "full")).toContain('<option value="full" selected="">Full access</option>');
    expect(form("codex", "full")).toContain("uses the network and any file without asking");
    expect(form("claude", "auto")).not.toContain('value="full"');
  });

  it("is named on the schedule's details", () => {
    const full = schedule({ provider: "codex", mode: "full", model: null });
    expect(renderToStaticMarkup(detail({ schedule: full }))).toContain("<li>Permissions: Full access</li>");
  });

  it("gives way to a mode with a reviewer when the model picked belongs to another provider", () => {
    const codex = initialForm(schedule({ provider: "codex", mode: "full" }), workspaces, catalogs);
    expect({ ...codex, ...pickModel(codex, "claude|sonnet", catalogs) }.mode).toBe("review");
    expect({ ...codex, ...pickModel(codex, "codex|gpt", catalogs) }.mode).toBe("full");
  });

  it("renders opt-in auto-review checkbox and sends autoReview on create and update", () => {
    const html = form("claude", "ask");
    expect(html).toContain("Auto-review permission requests");
    const start = initialForm(schedule({ autoReview: false }), workspaces, catalogs);
    expect(start.autoReview).toBe(false);
    expect(toRequest({ ...start, autoReview: true }).autoReview).toBe(true);
    expect(toUpdate(start, { ...start, autoReview: true })).toEqual({ autoReview: true });
  });
});
