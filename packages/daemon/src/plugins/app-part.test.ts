import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentToolRegistry } from "../agent-tools/registry.js";
import { PluginManager } from "./manager.js";
import { handlePluginApi } from "./routes.js";

let root: string;
let plugins: PluginManager;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gomsoon-plugin-app-"));
  plugins = new PluginManager({
    dir: path.join(root, "home"),
    appVersion: "0.1.0",
    registry: new AgentToolRegistry({ approve: async () => true }),
    env: process.env,
    agentFor: () => null,
    onSdk: async () => null,
    onPublish: () => {},
    onChange: () => {},
    onRemoved: async () => {},
    timing: { stopStepMs: 200 },
  });
  await plugins.start();
});

afterEach(async () => {
  await plugins.close();
  await rm(root, { recursive: true, force: true });
});

async function folder(files: Record<string, string>) {
  const dir = path.join(root, "src");
  await mkdir(dir, { recursive: true });
  const all = {
    "gomsoon-plugin.json": JSON.stringify({ id: "board", requirements: { gomsoon: ">=0.1.0" } }),
    "daemon.ts": "export default () => {};",
    ...files,
  };
  for (const [name, text] of Object.entries(all)) await writeFile(path.join(dir, name), text);
  return dir;
}

const get = (pathname: string) => handlePluginApi(plugins, "GET", pathname, async () => ({}));

/** Reads the whole app part the way the app does, one slice at a time. */
async function read(hash: string, length: number) {
  let code = "";
  while (code.length < length) {
    const response = await get(`/api/plugins/board/app/${hash}/${code.length}`);
    expect(response?.status).toBe(200);
    code += (response?.body as { data: string }).data;
  }
  return code;
}

/** Runs a bundle the way the app does, with a stand-in for React. */
function run(code: string) {
  const module = { exports: {} as { default?: (app: unknown) => void } };
  const require = (name: string) => {
    if (name === "react/jsx-runtime") return { jsx: (type: unknown, props: unknown) => ({ type, props }) };
    throw new Error(`no module ${name}`);
  };
  new Function("require", "module", "exports", code)(require, module, module.exports);
  return module.exports.default!;
}

describe("the app part of a plugin", () => {
  it("is absent for a plugin without an app entry", async () => {
    const summary = await plugins.install(await folder({}), true);
    expect(summary.app).toBeNull();
  });

  it("is bundled with React left to the app, and read in slices", async () => {
    const summary = await plugins.install(
      await folder({
        "app.tsx": `
          import type { App } from "@gomsoon/plugin-sdk/app";
          export default (app: App) => app.screens.add({ id: "a", title: "A", component: () => <b>hi</b> });
        `,
      }),
      true,
    );
    expect(summary.app).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), length: expect.any(Number), api: 1, install: expect.any(String) });
    const code = await read(summary.app!.hash, summary.app!.length);
    const added: Array<{ component: () => unknown }> = [];
    run(code)({ screens: { add: (screen: { component: () => unknown }) => added.push(screen) } });
    expect(added[0]!.component()).toEqual({ type: "b", props: { children: "hi" } });
  });

  it("refuses a slice of another version, and offers none while the plugin is off", async () => {
    const summary = await plugins.install(await folder({ "app.ts": "export default () => {};" }), true);
    expect((await get(`/api/plugins/board/app/${"0".repeat(64)}/0`))?.status).toBe(409);
    await plugins.setPluginEnabled("board", false);
    expect(plugins.get("board").app).toBeNull();
    expect((await get(`/api/plugins/board/app/${summary.app!.hash}/0`))?.status).toBe(409);
  });

  it("names each installation, and keeps the name while the plugin stays installed", async () => {
    const dir = await folder({ "app.ts": "export default () => {};" });
    const first = (await plugins.install(dir, true)).app!.install;
    await plugins.setPluginEnabled("board", false);
    await plugins.setPluginEnabled("board", true);
    expect((await plugins.reload("board")).app!.install).toBe(first);
    await plugins.remove("board");
    expect((await plugins.install(dir)).app!.install).not.toBe(first);
  });

  it("fails a plugin whose app part does not compile, naming the file", async () => {
    const summary = await plugins.install(await folder({ "app.tsx": "export default (" }), true);
    expect(summary.status).toBe("failed");
    expect(summary.error).toContain("app.tsx");
  });

  it("refuses style sheets, which would restyle the whole app", async () => {
    const summary = await plugins.install(
      await folder({ "app.ts": 'import "./x.css";\nexport default () => {};', "x.css": "body{}" }),
      true,
    );
    expect(summary.error).toContain("style sheet");
  });
});
