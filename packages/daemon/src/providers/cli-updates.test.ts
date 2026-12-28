import { expect, it, vi } from "vitest";
import { CliUpdatesSchema } from "@gomsoon/protocol";
import { CliUpdates } from "./cli-updates.js";

it("checks without installing, rejects stale requests and shares a single installation", async () => {
  let installed = "1.0.0";
  let finish!: () => void;
  const install = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          installed = "1.1.0";
          resolve();
        };
      }),
  );
  const check = vi.fn(async () => "1.1.0");
  const updates = new CliUpdates(
    () => [{ provider: "codex", name: "Codex" }],
    async () => ({
      installed,
      identity: "brew",
      verify: async () => installed,
      check,
      install,
    }),
    vi.fn(),
  );
  const get = async () =>
    CliUpdatesSchema.parse((await updates.request("GET", new URL("http://localhost/api/cli-updates"))).body)
      .items[0]!;
  const post = (version: string) =>
    updates.request("POST", new URL("http://localhost/api/cli-updates/codex"), { version });
  expect((await get()).status).toBe("available");
  await get();
  expect(check).toHaveBeenCalledTimes(1);
  expect(install).not.toHaveBeenCalled();
  expect((await post("2.0.0")).status).toBe(409);
  await Promise.all([post("1.1.0"), post("1.1.0")]);
  expect(install).toHaveBeenCalledTimes(1);
  expect((await get()).status).toBe("updating");
  finish();
  await vi.waitFor(async () => expect(await get()).toMatchObject({ status: "updated", installed: "1.1.0" }));
});

it("reports an inconclusive check separately and never returns raw errors", async () => {
  const updates = new CliUpdates(
    () => [{ provider: "custom", name: "Agent" }],
    async () => {
      throw Error("private");
    },
    vi.fn(),
  );
  const result = await updates.request("GET", new URL("http://localhost/api/cli-updates"));
  expect(result.body).toMatchObject({ items: [{ status: "error" }] });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("checks automatically but revalidates the installation before writing", async () => {
  let identity = "first";
  const install = vi.fn();
  const check = vi.fn(async () => "2.0.0");
  const service = new CliUpdates(
    () => [{ provider: "grok", name: "Grok" }],
    async () => ({ identity, verify: async () => "1.0.0", installed: "1.0.0", install, check }),
    vi.fn(),
  );
  service.start();
  try {
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    identity = "second";
    const url = new URL("http://localhost/api/cli-updates/grok");
    await service.request("POST", url, { version: "2.0.0" });
    await vi.waitFor(async () =>
      expect((await service.request("GET", new URL("http://localhost/api/cli-updates"))).body).toMatchObject({
        items: [{ status: "error" }],
      }),
    );
    expect(install).not.toHaveBeenCalled();
  } finally {
    service.dispose();
  }
});

it("does not credit another installation discovered after the updater exits", async () => {
  let switched = false;
  const service = new CliUpdates(
    () => [{ provider: "claude", name: "Claude Code" }],
    async () => ({
      verify: async () => "3.0.0",
      installed: switched ? "3.0.0" : "1.0.0",
      identity: switched ? "other" : "original",
      check: async () => "2.0.0",
      install: async () => {
        switched = true;
      },
    }),
    vi.fn(),
  );
  const url = new URL("http://localhost/api/cli-updates");
  await service.request("GET", url);
  await service.request("POST", new URL("/api/cli-updates/claude", url), { version: "2.0.0" });
  await vi.waitFor(async () =>
    expect((await service.request("GET", url)).body).toMatchObject({ items: [{ status: "error" }] }),
  );
});
