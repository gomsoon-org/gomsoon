import { basename, join } from "node:path";
import { withPathFallbacks } from "./launch-config.js";

export const OMP_ID = "oh-my-pi";
export const OMP_INSTALL = "Install Oh My Pi on the host and make omp available on PATH, in ~/.local/bin or in ~/.bun/bin.";
export const OMP_SETUP = "Check that omp acp --approval-mode always-ask works on the host and configure a model with /login in omp.";

export function withOmpBins(env: Record<string, string>) {
  const home = env.HOME;
  return home ? withPathFallbacks(env, [join(home, ".local", "bin"), join(home, ".bun", "bin")]) : env;
}

// Both CLI spellings start the same ACP server. Do not match Pi or unrelated omp subcommands.
export function isOmp(agent: { executable: string; args: readonly string[] }) {
  if (basename(agent.executable) !== "omp") return false;
  const args = agent.args;
  const offset = args[0] === "acp" ? 1 : args[0] === "--mode" && args[1] === "acp" ? 2 : 0;
  return offset > 0 && (args.length === offset ||
    (args.length === offset + 2 && args[offset] === "--approval-mode" && args[offset + 1] === "always-ask"));
}

export function launchArgs(agent: { executable: string; args: readonly string[] }) {
  // Keep saved settings intact. The CLI otherwise defaults to automatic approval.
  return isOmp(agent) && !agent.args.includes("--approval-mode")
    ? [...agent.args, "--approval-mode", "always-ask"]
    : [...agent.args];
}
