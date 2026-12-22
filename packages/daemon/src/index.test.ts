import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "./index.js";

describe("@gomsoon/daemon", () => {
  let daemon: RunningDaemon | undefined;
  let tempHome: string | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tempHome) {
      await rm(tempHome, { recursive: true, force: true });
      tempHome = undefined;
    }
  });

  it("serves /healthz and persists sidebar ordering atomically", async () => {
    tempHome = await mkdtemp(join(tmpdir(), "gomsoon-daemon-test-"));
    daemon = await startDaemon({
      homeDir: tempHome,
      config: { host: "127.0.0.1", port: 0 },
    });

    const healthRes = await fetch(`http://${daemon.host}:${daemon.port}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("gomsoon-daemon");

    const updated = await daemon.updateSidebarState({
      projectOrder: ["proj-a", "proj-b"],
      pinnedWorkspaceIds: ["ws-1"],
    });
    expect(updated.version).toBe(1);
    expect(updated.projectOrder).toEqual(["proj-a", "proj-b"]);

    const sidebarRes = await fetch(`http://${daemon.host}:${daemon.port}/api/sidebar`);
    const sidebarJson = (await sidebarRes.json()) as { projectOrder: string[] };
    expect(sidebarJson.projectOrder).toEqual(["proj-a", "proj-b"]);
  });
});
