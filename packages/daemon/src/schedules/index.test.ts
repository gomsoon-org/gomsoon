import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createSchedules } from "./index.js";

let home: string | undefined;
afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
});

it("answers early requests only once the schedules are read, and reports run results", async () => {
  home = await mkdtemp(path.join(tmpdir(), "gomsoon-schedules-"));
  await mkdir(path.join(home, "schedules"));
  const id = "sch-0123456789ab";
  const at = "2026-12-24T09:00:00.000Z";
  await writeFile(
    path.join(home, "schedules", `${id}.json`),
    JSON.stringify({
      ...{ id, name: null, prompt: "Check the build", cwd: "/work/project", provider: "claude" },
      ...{ model: null, reasoningEffort: null, mode: "auto", cron: "0 9 * * *", timeZone: "UTC" },
      ...{ status: "active", nextRunAt: "2099-01-01T09:00:00.000Z", runCount: 1, maxRuns: null },
      ...{ endDate: null, archiveOnFinish: false, createdAt: at, updatedAt: at },
      runs: [
        {
          ...{ id: "run-1", trigger: "schedule", scheduledFor: at, startedAt: at, endedAt: null },
          ...{ status: "running", sessionId: null, error: null },
        },
      ],
    }),
  );
  const results: string[] = [];
  const schedules = createSchedules({
    homeDir: home,
    chat: {} as never,
    workspaces: {} as never,
    getConfig: () => ({}) as never,
    agentTools: { registry: { register: () => undefined } } as never,
    onChange: () => undefined,
    onRunFinished: (_schedule, run) => results.push(run.status),
  });

  let answered = false;
  const early = schedules
    .handleApi("GET", `/api/schedules/${id}`, async () => undefined)
    .then((response) => {
      answered = true;
      return response;
    });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(answered).toBe(false);

  await schedules.start();
  expect(await early).toMatchObject({ status: 200 });
  expect(results).toEqual(["failed"]);
  await schedules.close();
});
