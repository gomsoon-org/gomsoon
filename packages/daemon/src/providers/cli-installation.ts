import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { valid } from "semver";
import type { DaemonConfig } from "@gomsoon/protocol";
import type { Agent, Installation } from "./cli-updates.js";
import { OMP_ID, withOmpBins } from "./omp.js";
import { HOPLITE_ID } from "./hoplite.js";
import { createProviderEnv, resolveExecutablePath, resolveProviderCommand } from "./launch-config.js";
import { FX_ID } from "./fx.js";
import { MISTRAL_VIBE_ID, withLocalBin } from "./mistral-vibe.js";
import { OPENCODE_ID, withOpenCodeBin } from "./opencode.js";

const execute = promisify(execFile);
// An executable name alone is ambiguous (for example, multiple packages provide goose).
const brewPackages = new Map<string, string[]>([
  ["claude", ["claude-code", "claude-code@latest", "claude-code@stable"]],
  ["codex", ["codex"]],
  ["antigravity", ["antigravity-cli"]],
  ["gemini", ["gemini-cli"]],
  ["muse", ["muse-code"]],
  ["mistral-vibe", ["mistral-vibe"]],
  ["fx", ["fx-agent"]],
  ["opencode", ["opencode"]],
  ["grok", ["grok-build"]],
  ["goose", ["block-goose-cli"]],
  ["cursor", ["cursor-cli"]],
  ["kimi", ["kimi-cli"]],
  ["kiro", ["kiro-cli"]],
]);
const npmPackages = new Map([
  ["claude", "@anthropic-ai/claude-code"],
  ["codex", "@openai/codex"],
  ["gemini", "@google/gemini-cli"],
  ["pi", "@earendil-works/pi-coding-agent"],
  ["opencode", "opencode-ai"],
]);

async function release(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(7000), redirect: "error" });
  if (!response.ok) throw Error();
  return response;
}

// Only use package managers for the prefix that actually owns the resolved binary.
// Never run a user-supplied command to discover a version.
export async function inspectCli(
  agent: Agent,
  config: DaemonConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<Installation | string | null> {
  if (!agent.binary) return "No managed updater for this custom command or plugin.";
  if (["npx", "uvx"].includes(agent.binary)) return "The catalog pins this version for each launch.";
  const catalog = agent.catalogId;
  const { binary, prefixArgs } = catalog
    ? { binary: agent.binary, prefixArgs: [] }
    : resolveProviderCommand(agent.provider, config);
  if (prefixArgs.length) return "This command uses a custom launcher.";
  const rawEnv = catalog ? baseEnv : createProviderEnv(agent.provider, config, { baseEnv });
  const withInstallerBin =
    agent.provider === MISTRAL_VIBE_ID || agent.provider === FX_ID || catalog === HOPLITE_ID
      ? withLocalBin
      : catalog === OMP_ID ? withOmpBins : agent.provider === OPENCODE_ID ? withOpenCodeBin : undefined;
  const env =
    withInstallerBin
      ? withInstallerBin(
          Object.fromEntries(
            Object.entries(rawEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
          ),
        )
      : rawEnv;
  const file = await resolveExecutablePath(binary, env);
  if (!file) return null;
  const identity = await realpath(file);
  const home = baseEnv.HOME || homedir();
  const run = async (command: string, args: string[]) => {
    await execute(command, args, {
      cwd: home,
      env: { ...baseEnv, HOMEBREW_NO_INSTALL_CLEANUP: "1" },
      timeout: 300000,
      maxBuffer: 4 * 1024 * 1024,
    });
  };
  const verify = async () => {
    const { stdout } = await execute(file, ["--version"], {
      cwd: home,
      env: baseEnv,
      timeout: 10000,
      maxBuffer: 65536,
    });
    return stdout.match(/\b(?:v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1];
  };
  const brew = /^(\/opt\/homebrew|\/usr\/local)\/(Caskroom|Cellar)\/([a-z0-9][a-z0-9+@.-]*)\/([^/]+)\//.exec(
    identity,
  );
  if (brew && file === join(brew[1]!, "bin", agent.binary) && binary === agent.binary) {
    const [, prefix, dir, token, version] = brew;
    const cask = dir === "Caskroom";
    if (!brewPackages.get(catalog ?? agent.provider)?.includes(token!))
      return "Homebrew package does not match this agent.";
    const receipt = join(prefix!, dir!, token!, cask ? ".metadata" : version!, "INSTALL_RECEIPT.json");
    const source = JSON.parse(await readFile(receipt, "utf8")).source;
    if (source?.tap !== (cask ? "homebrew/cask" : "homebrew/core"))
      return "Use the original Homebrew tap to update.";
    const installed = version!.split(/[,_]/)[0]!;
    if (!valid(installed)) return "Check this version in Homebrew.";
    return {
      identity: join(prefix!, dir!, token!),
      verify,
      installed,
      async check() {
        const data = await (
          await release("https://formulae.brew.sh/api/" + (cask ? "cask" : "formula") + "/" + token + ".json")
        ).json();
        if (cask ? data.token !== token : data.name !== token) throw Error();
        return cask ? data.version.split(",")[0] : data.versions.stable;
      },
      install: () => run(join(prefix!, "bin/brew"), ["upgrade", cask ? "--cask" : "--formula", token!]),
    };
  }
  const native = join(await realpath(home), ".local/share/claude/versions") + "/";
  if (
    agent.provider === "claude" &&
    identity.startsWith(native) &&
    valid(identity.slice(native.length)) &&
    file === join(home, ".local/bin/claude")
  ) {
    const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    if (configDir !== (baseEnv.CLAUDE_CONFIG_DIR || join(home, ".claude")))
      return "Use the updater for this Claude configuration.";
    return {
      identity: file,
      verify,
      installed: identity.slice(native.length),
      async check() {
        const settings = await readFile(join(configDir, "settings.json"), "utf8").catch((error) => {
          if (error.code === "ENOENT") return "{}";
          throw error;
        });
        const channel = JSON.parse(settings).autoUpdatesChannel ?? "latest";
        if (!["latest", "stable", "rc"].includes(channel)) throw Error();
        return (
          await (await release("https://downloads.claude.ai/claude-code-releases/" + channel)).text()
        ).trim();
      },
      install: () => run(file, ["update"]),
    };
  }
  const pkg = npmPackages.get(agent.provider);
  if (pkg && file.endsWith("/bin/" + agent.binary)) {
    const prefix = file.slice(0, -("/bin/" + agent.binary).length);
    const root = join(prefix, "lib/node_modules", pkg);
    if (identity.startsWith(root + "/") && prefix && binary === agent.binary) {
      const info = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      if (info.name !== pkg || !valid(info.version)) throw Error();
      const npm = await resolveExecutablePath("npm", baseEnv);
      if (!npm) return "The npm updater is unavailable.";
      return {
        identity: root,
        verify,
        exact: true,
        installed: info.version,
        async check() {
          return (await (await release("https://registry.npmjs.org/" + pkg + "/latest")).json()).version;
        },
        install: (version) => run(npm, ["install", "--global", "--prefix", prefix, pkg + "@" + version]),
      };
    }
  }
  return "This installation is managed outside Gomsoon. Use its original installer.";
}
