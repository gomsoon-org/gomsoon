import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PluginManager } from "../plugins/manager.js";
import { handlePluginApi } from "../plugins/routes.js";
import { runCli } from "./run.js";

let root: string;
let server: Server | null = null;
let manager: PluginManager | null = null;

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for condition");
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gomsoon-plugin-dev-"));
});

afterEach(async () => {
  await manager?.close();
  manager = null;
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await rm(root, { recursive: true, force: true });
});

describe("gomsoon plugin dev", () => {
  it("watches a local folder plugin, reloads backend and UI on save, and surfaces build errors cleanly", async () => {
    const pluginDir = path.join(root, "demo-plugin");
    const dataDir = path.join(root, "plugins");
    await mkdir(pluginDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    await writeFile(
      path.join(pluginDir, "gomsoon-plugin.json"),
      JSON.stringify({
        id: "dev-demo",
        name: "Dev Demo",
        version: "0.1.0",
        requirements: { gomsoon: ">=0.2.0" },
      }),
    );
    await writeFile(
      path.join(pluginDir, "daemon.ts"),
      `export default function (gomsoon) {
        gomsoon.requests.handle("version", () => ({ v: 1 }));
      }`,
    );
    await writeFile(
      path.join(pluginDir, "app.tsx"),
      `export default function (app) {
        app.workbench.addTab({ id: "demo", title: "Demo v1", component: () => null });
      }`,
    );

    const tools = new Map<string, unknown>();
    manager = new PluginManager({
      dir: dataDir,
      appVersion: "0.2.58",
      registry: {
        register: (tool) => {
          tools.set(tool.name, tool);
          return () => tools.delete(tool.name);
        },
        has: (name) => tools.has(name),
      },
      env: process.env,
      agentFor: () => null,
      onSdk: async () => null,
      onPublish: () => {},
      onChange: () => {},
      onRemoved: async () => {},
      timing: { stopStepMs: 200 },
    });
    await manager.start();
    await manager.setEnabled(true);
    await manager.install(pluginDir);

    const initialHash = manager.get("dev-demo").app?.hash;
    expect(initialHash).toBeTruthy();
    expect(await manager.request("dev-demo", "version", {})).toEqual({ v: 1 });

    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const result = await handlePluginApi(manager!, req.method ?? "GET", req.url ?? "/", async () =>
        raw ? JSON.parse(raw) : undefined,
      );
      if (!result) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify(result.body));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const out: string[] = [];
    const err: string[] = [];
    const controller = new AbortController();
    const devPromise = runCli(["plugin", "dev", "dev-demo"], {
      env: { ...process.env, GOMSOON_PORT: String(port) },
      out: (line) => out.push(line),
      error: (line) => err.push(line),
      signal: controller.signal,
    });

    await waitFor(() => out.some((line) => line.includes("Watching dev-demo")));

    // 1. Modify backend daemon.ts and verify automatic reload
    await writeFile(
      path.join(pluginDir, "daemon.ts"),
      `export default function (gomsoon) {
        gomsoon.requests.handle("version", () => ({ v: 2 }));
      }`,
    );
    await waitFor(async () => {
      try {
        const res = (await manager!.request("dev-demo", "version", {})) as { v: number };
        return res.v === 2;
      } catch {
        return false;
      }
    });
    expect(out.some((line) => line.includes("Reloaded dev-demo"))).toBe(true);

    // 2. Modify UI app.tsx and verify updated UI bundle hash
    await writeFile(
      path.join(pluginDir, "app.tsx"),
      `export default function (app) {
        app.workbench.addTab({ id: "demo", title: "Demo v2", component: () => null });
      }`,
    );
    await waitFor(() => {
      const nextHash = manager!.get("dev-demo").app?.hash;
      return Boolean(nextHash && nextHash !== initialHash);
    });

    // 3. Introduce a build/syntax error and verify it is surfaced cleanly without crashing
    await writeFile(path.join(pluginDir, "daemon.ts"), `export default function ( { broken syntax`);
    await waitFor(() => err.some((line) => line.includes("Reload failed for dev-demo")));

    // 4. Fix the syntax error and verify recovery
    await writeFile(
      path.join(pluginDir, "daemon.ts"),
      `export default function (gomsoon) {
        gomsoon.requests.handle("version", () => ({ v: 3 }));
      }`,
    );
    await waitFor(async () => {
      try {
        const res = (await manager!.request("dev-demo", "version", {})) as { v: number };
        return res.v === 3;
      } catch {
        return false;
      }
    });

    controller.abort();
    expect(await devPromise).toBe(0);
  });
});
