// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatToolCall, ScheduleSummary } from "@gomsoon/protocol";
import * as api from "../api";
import { extractInlineSchedules } from "./inline-schedule";
import { InlineScheduleCards, InlineScheduleContext } from "./InlineScheduleCard";
import { initialForm, toUpdate } from "./form-model";
import { ScheduleFormDialog } from "./ScheduleFormDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(node: React.ReactNode): HTMLDivElement {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(node);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.restoreAllMocks();
});

const toolCall = (overrides: Partial<ChatToolCall>): ChatToolCall => ({
  id: "tc-1",
  name: "mcp__gomsoon__create_schedule",
  summary: "",
  status: "done",
  input: JSON.stringify({ prompt: "Check PR #333 CI", after: "30m" }),
  output: JSON.stringify({
    schedule: {
      id: "sch-abcdef123456",
      kind: "once",
      name: "Check PR #333 CI",
      cron: null,
      runAt: "2027-01-02T06:30:00.000Z",
      timeZone: "Australia/Melbourne",
      status: "active",
      nextRunAt: "2027-01-02T06:30:00.000Z",
      running: false,
    },
  }),
  ...overrides,
});

const summary = (overrides: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id: "sch-abcdef123456",
  kind: "once",
  name: "Check PR #333 CI",
  prompt: "Check GitHub Actions for PR #333",
  cwd: "/Users/dev/project",
  provider: "claude",
  model: null,
  reasoningEffort: null,
  mode: "auto",
  cron: null,
  runAt: "2027-01-02T06:30:00.000Z",
  timeZone: "Australia/Melbourne",
  maxRuns: 1,
  endDate: null,
  archiveOnFinish: true,
  autoReview: false,
  status: "active",
  nextRunAt: "2027-01-02T06:30:00.000Z",
  runPending: false,
  runCount: 0,
  createdAt: "2027-01-02T06:00:00.000Z",
  updatedAt: "2027-01-02T06:00:00.000Z",
  lastRun: null,
  running: false,
  ...overrides,
});

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
}

describe("extractInlineSchedules", () => {
  it("extracts schedules across provider tool name formats and deduplicates by id", () => {
    const calls = [
      toolCall({ id: "tc-1", name: "mcp__gomsoon__create_schedule" }),
      toolCall({
        id: "tc-2",
        name: "gomsoon:update_schedule",
        input: JSON.stringify({ scheduleId: "sch-abcdef123456", name: "Renamed check" }),
        output: JSON.stringify({
          schedule: {
            id: "sch-abcdef123456",
            kind: "once",
            name: "Renamed check",
            cron: null,
            runAt: "2027-01-02T07:00:00.000Z",
            timeZone: "Australia/Melbourne",
            status: "active",
            nextRunAt: "2027-01-02T07:00:00.000Z",
          },
        }),
      }),
      toolCall({ id: "tc-3", name: "list_schedules", output: JSON.stringify({ schedules: [] }) }),
      toolCall({ id: "tc-4", name: "create_schedule", status: "error" }),
    ];

    const items = extractInlineSchedules(calls);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "sch-abcdef123456",
      name: "Renamed check",
      prompt: "Check PR #333 CI",
      kind: "once",
    });
  });

  it("extracts from Claude content block arrays and Codex mcpToolCall items", () => {
    const claudeCall = toolCall({
      id: "tc-claude",
      name: "mcp__gomsoon__create_schedule",
      output: JSON.stringify([
        {
          type: "text",
          text: JSON.stringify({
            schedule: {
              id: "sch-111122223333",
              kind: "once",
              name: "Claude check",
              cron: null,
              runAt: "2027-01-02T08:00:00.000Z",
              timeZone: "UTC",
              status: "active",
              nextRunAt: "2027-01-02T08:00:00.000Z",
            },
          }),
        },
      ]),
    });

    const codexCall = toolCall({
      id: "tc-codex",
      name: "mcpToolCall",
      summary: "gomsoon/create_schedule",
      input: JSON.stringify({
        server: "gomsoon",
        tool: "create_schedule",
        arguments: { prompt: "Codex check", after: "1h" },
      }),
      output: JSON.stringify({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              schedule: {
                id: "sch-444455556666",
                kind: "once",
                name: null,
                cron: null,
                runAt: "2027-01-02T09:00:00.000Z",
                timeZone: "UTC",
                status: "active",
                nextRunAt: "2027-01-02T09:00:00.000Z",
              },
            }),
          },
        ],
      }),
    });

    const items = extractInlineSchedules([claudeCall, codexCall]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "sch-111122223333", name: "Claude check" });
    expect(items[1]).toMatchObject({ id: "sch-444455556666", prompt: "Codex check" });
  });
});

describe("InlineScheduleCards", () => {
  it("renders live schedule state and triggers Run now, Pause, Resume, and Cancel", async () => {
    const actSpy = vi.spyOn(api, "actOnSchedule").mockResolvedValue({} as never);
    const refresh = vi.fn(async () => {});

    const renderWith = (item: ScheduleSummary) =>
      mount(
        <InlineScheduleContext.Provider
          value={{
            schedules: { "sch-abcdef123456": item },
            syncedSeq: 1,
            ensureLoaded: () => {},
            refresh,
          }}
        >
          <InlineScheduleCards calls={[toolCall({})]} />
        </InlineScheduleContext.Provider>,
      );

    const el = renderWith(summary());
    expect(el.textContent).toContain("Check PR #333 CI");
    expect(el.textContent).toContain("Active");
    expect(el.textContent).toContain("Australia/Melbourne");

    await act(async () => {
      buttonByText(el, "Run now")!.click();
    });
    expect(actSpy).toHaveBeenCalledWith("sch-abcdef123456", "run");
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonByText(el, "Pause")!.click();
    });
    expect(actSpy).toHaveBeenCalledWith("sch-abcdef123456", "pause");

    renderWith(summary({ status: "paused", nextRunAt: null }));
    expect(el.textContent).toContain("Paused");
    await act(async () => {
      buttonByText(el, "Resume")!.click();
    });
    expect(actSpy).toHaveBeenCalledWith("sch-abcdef123456", "resume");

    await act(async () => {
      buttonByText(el, "Cancel")!.click();
    });
    expect(actSpy).toHaveBeenCalledWith("sch-abcdef123456", "cancel");

    renderWith(summary({ status: "canceled", nextRunAt: null }));
    expect(el.textContent).toContain("Canceled");
    expect(buttonByText(el, "Run now")).toBeUndefined();
    expect(buttonByText(el, "Cancel")).toBeUndefined();
  });

  it("does not flash Deleted for a newly created schedule before a post-mount sync completes", () => {
    const refresh = vi.fn(async () => {});
    const el = mount(
      <InlineScheduleContext.Provider
        value={{
          schedules: {},
          syncedSeq: 1,
          ensureLoaded: () => {},
          refresh,
        }}
      >
        <InlineScheduleCards calls={[toolCall({})]} />
      </InlineScheduleContext.Provider>,
    );
    expect(el.textContent).toContain("Active");
    expect(el.textContent).not.toContain("Deleted");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("includes at in toUpdate when only timeZone changes on a one-shot schedule", () => {
    const start = initialForm(
      {
        ...summary(),
        runs: [],
      },
      [{ id: "w1", name: "gomsoon", cwd: "/Users/dev/project" } as never],
      [],
      "Australia/Melbourne",
    );
    const updated = toUpdate(start, { ...start, timeZone: "UTC" });
    expect(updated).toMatchObject({ timeZone: "UTC", at: start.at });
  });
});

describe("ScheduleFormDialog one-shot mode", () => {
  it("creates a one-shot schedule via after without a cron expression", async () => {
    const created = vi.spyOn(api, "createSchedule").mockResolvedValue({} as never);
    const onSaved = vi.fn();

    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };

    const el = mount(
      <ScheduleFormDialog
        schedule={null}
        workspaces={[{ id: "w1", name: "gomsoon", cwd: "/Users/dev/gomsoon" } as never]}
        catalogs={[
          {
            provider: "claude",
            enabled: true,
            available: true,
            models: [{ id: "sonnet", label: "Sonnet", isDefault: true }],
          } as never,
        ]}
        onClose={() => {}}
        onSaved={onSaved}
      />,
    );

    const textarea = el.querySelector("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => {
      setter.call(textarea, "Check PR #333 status");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    act(() => {
      buttonByText(el, "One-shot")!.click();
    });
    expect(el.textContent).not.toContain("Cron expression");
    expect(el.textContent).not.toContain("Run limit (optional)");

    act(() => {
      buttonByText(el, "2h")!.click();
    });

    const form = el.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(created).toHaveBeenCalledTimes(1);
    const payload = created.mock.calls[0]![0];
    expect(payload).toMatchObject({
      prompt: "Check PR #333 status",
      after: "2h",
      maxRuns: 1,
      endDate: null,
    });
    expect("cron" in payload).toBe(false);
  });
});
