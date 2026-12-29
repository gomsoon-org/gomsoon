import { afterEach, expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { inspectCli } from "./cli-installation.js";

const mock = vi.hoisted(() => ({ realpath: vi.fn(), readFile: vi.fn(), run: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  access: async () => {},
  stat: async () => ({ isFile: () => true }),
  realpath: mock.realpath,
  readFile: mock.readFile,
}));
vi.mock("node:child_process", () => ({
  execFile: (cmd: string, args: string[], opts: unknown, cb: Function) => {
    mock.run(cmd, args);
    cb(null, { stdout: "2.0.0" });
  },
}));
afterEach(() => vi.resetAllMocks());
const config = DaemonConfigSchema.parse({});
const env = { PATH: "/opt/homebrew/bin", HOME: "/home/dev" };

it.each([
  ["codex", "codex", "Caskroom", "codex", "--cask", "homebrew/cask"],
  ["gemini", "gemini", "Cellar", "gemini-cli", "--formula", "homebrew/core"],
  ["opencode", "opencode", "Cellar", "opencode", "--formula", "homebrew/core"],
  ["acp-1", "grok", "Caskroom", "grok-build", "--cask", "homebrew/cask"],
])("upgrades only the Homebrew package that supplies %s", async (provider, binary, dir, token, flag, tap) => {
  mock.realpath.mockResolvedValue("/opt/homebrew/" + dir + "/" + token + "/1.2.3/bin/" + binary);
  mock.readFile.mockResolvedValue(JSON.stringify({ source: { tap } }));
  const agent = { provider, name: provider, binary, catalogId: binary === "grok" ? "grok" : undefined };
  const found = await inspectCli(agent, config, env);
  if (!found || typeof found === "string") throw Error("missing installation");
  expect(found.installed).toBe("1.2.3");
  expect(mock.run).not.toHaveBeenCalled();
  await found.install("2.0.0");
  expect(mock.run).toHaveBeenCalledWith("/opt/homebrew/bin/brew", ["upgrade", flag, token]);
  mock.readFile.mockResolvedValue(JSON.stringify({ source: { tap: "other/tap" } }));
  expect(typeof (await inspectCli(agent, config, env))).toBe("string");
});

it("does not upgrade a launcher or an unrelated package", async () => {
  mock.realpath.mockResolvedValue("/opt/homebrew/Cellar/goose/1.0.0/bin/goose");
  expect(
    await inspectCli({ provider: "acp-1", catalogId: "goose", name: "Goose", binary: "goose" }, config, env),
  ).toContain("does not match");
  expect(await inspectCli({ provider: "custom", name: "Custom" }, config, env)).toContain("custom");
  expect(mock.run).not.toHaveBeenCalled();
});

it.each([
  ["codex", "Codex", "@openai/codex", "bin/codex.js"],
  ["opencode", "OpenCode", "opencode-ai", "bin/opencode.exe"],
])("targets the global npm prefix and exact package version of %s", async (provider, name, pkg, entry) => {
  mock.realpath
    .mockResolvedValueOnce(`/opt/homebrew/lib/node_modules/${pkg}/${entry}`)
    .mockResolvedValueOnce(env.HOME);
  mock.readFile.mockResolvedValue(JSON.stringify({ name: pkg, version: "1.0.0" }));
  const found = await inspectCli({ provider, name, binary: provider }, config, env);
  if (!found || typeof found === "string") throw Error("missing installation");
  await found.install("2.0.0");
  expect(mock.run).toHaveBeenCalledWith("/opt/homebrew/bin/npm", [
    "install",
    "--global",
    "--prefix",
    "/opt/homebrew",
    `${pkg}@2.0.0`,
  ]);
});
