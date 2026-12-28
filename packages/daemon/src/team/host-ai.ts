import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  resolveProviderAccountOrder, TeamProviderCatalogSchema, type ProviderAccountsPool,
  type ProviderCatalogSnapshot, type TeamProviderCatalog,
} from "@gomsoon/protocol";
import { getEligibleAccountsForPool, isCooldownExpired } from "../accounts/turn-router.js";
import type { ProviderLaunchSpec } from "../providers/types.js";
import { CodexRpc } from "./codex-rpc.js";
import { ProviderRunError, hostProvider, type RunSharing } from "./provider.js";

type Pool = Pick<ProviderAccountsPool, "accounts" | "workspaceOrders" | "policy">;
export interface HostAI {
  pool(): Pool;
  discover(): Promise<ProviderCatalogSnapshot>;
  launch(id: string, model?: string): Promise<ProviderLaunchSpec>;
}

export function availableAccounts(pool: Pool, key: string) {
  const { accounts } = resolveProviderAccountOrder(pool, key);
  return getEligibleAccountsForPool(accounts, pool.policy.autoFallbackEnabled)
    .filter(account => account.status === "ready" || isCooldownExpired(account, Date.now()));
}

export function publicCatalog(source: ProviderCatalogSnapshot) {
  const { provider, enabled, available, discoveredAt } = source;
  const models = source.models.map(({ id, label, isDefault, supportsReasoningEffort, reasoningLevels,
    defaultReasoningLevel }) => ({
    provider, id, label, isDefault, supportsReasoningEffort, reasoningLevels, defaultReasoningLevel,
  }));
  const result = TeamProviderCatalogSchema.safeParse({
    provider, enabled, available, binaryPath: null, discoveredAt, models, accessModes: source.accessModes?.filter(mode => mode !== "review" && mode !== "edits"),
  });
  return result.success && models.length ? result.data : undefined;
}

let source: ((share: string) => Promise<TeamProviderCatalog[]>) | undefined;
export function configureHostCatalogs(read?: typeof source) { source = read; }
export async function hostCatalogs(share: string) { return source ? source(share) : []; }

/** Only the host starts the configured CLI. No sign-in files or environment are mounted in the project VM. */
async function* hostTurn(spec: ProviderLaunchSpec, options: RunSharing, run: (rpc: CodexRpc) => AsyncIterable<string>) {
  const cwd = await mkdtemp(join(tmpdir(), "gomsoon-shared-"));
  try {
    if (!options.authorized?.()) throw new ProviderRunError("cancelled");
    const child = spawn(spec.command, [...spec.args, "--forced-login-method", "chatgpt"], {
      cwd, env: spec.env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const rpc = new CodexRpc(text => new Promise<void>((ok, fail) =>
      child.stdin.write(text, error => error ? fail(error) : ok())));
    const close = () => {
      rpc.end();
      child.stdin.end();
    };
    child.once("error", close);
    child.once("close", () => rpc.end());
    child.stdin.on("error", close);
    child.stdout.setEncoding("utf8").on("data", text => rpc.receive(text));
    try {
      await rpc.request("initialize", { clientInfo: { name: "gomsoon", version: "0.1.0" },
        capabilities: { experimentalApi: true } });
      rpc.notify("initialized", {});
      const info = await rpc.request("account/read", { refreshToken: false });
      if (info?.account?.type !== "chatgpt") throw new ProviderRunError("signed_out");
      yield* run(rpc);
    } finally {
      close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function hostRuntime(host: HostAI, workspace: (share: string) => string) {
  async function catalogs(share: string) {
    const key = workspace(share);
    const pool = host.pool();
    const candidates = getEligibleAccountsForPool(resolveProviderAccountOrder(pool, key).accounts, pool.policy.autoFallbackEnabled);
    if (!candidates.some(a => a.status === "ready" || a.status === "cooldown")) return [];
    const catalog = publicCatalog(await host.discover());
    return catalog && key ? [catalog] : [];
  }

  const codex = hostProvider(async function* (share, options, run) {
    const key = workspace(share);
    const attempted = new Set<string>();
    let failure = new ProviderRunError("usage_limit");
    let started = false;
    while (options.authorized?.()) {
      const account = availableAccounts(host.pool(), key).find(a => !attempted.has(a.id));
      if (!account) throw failure;
      attempted.add(account.id);
      try {
        const spec = await host.launch(account.id, options?.model);
        if (spec.accountId !== account.id || spec.provider !== "codex" ||
            !availableAccounts(host.pool(), key).some(a => a.id === account.id)) {
          throw new ProviderRunError("unavailable");
        }
        const use = (rpc: CodexRpc) => run(rpc, step => {
          started = true;
          options.progress?.(step);
        });
        for await (const chunk of hostTurn(spec, options, use)) {
          started = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (!options.authorized?.()) break;
        if (!(error instanceof ProviderRunError)) throw new ProviderRunError("unavailable");
        if (started || (error.code !== "usage_limit" && error.code !== "signed_out")) throw error;
        failure = error;
      }
    }
    throw new ProviderRunError("cancelled");
  });
  return { catalogs, providers: { codex } };
}
