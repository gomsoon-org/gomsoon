/** `gomsoon worktree` subcommands backed by the local daemon workspace/worktree API. */
import type {
  CreateWorktreeRequest,
  TeardownDecision,
  WorkspaceRecord,
  WorkspaceRemoval,
  WorktreeSetup,
} from "@gomsoon/protocol";
import {
  call,
  CliError,
  emitError,
  emitUsage,
  EXIT_OK,
  hasGroupHelp,
  oneLine,
  type CliIo,
} from "./client.js";

export const WORKTREE_LINES = [
  "  gomsoon worktree list [--workspace <id>] [--json]",
  "  gomsoon worktree create --workspace <id> [--branch <name>] [--base <ref>] [--existing <branch>] [--json]",
  "  gomsoon worktree remove <id> [--force] [--confirm <token>] [--teardown run|skip] [--json]",
];

const WORKTREE_USAGE = ["Usage:", ...WORKTREE_LINES].join("\n");

function worktreeLine(ws: WorkspaceRecord): string {
  return [ws.id, ws.git?.branch ?? "-", ws.cwd, ws.name].map(oneLine).join("  ");
}

function isLinkedWorktree(ws: WorkspaceRecord): boolean {
  return Boolean(ws.worktree || ws.git?.linked);
}

function sameRepository(a: WorkspaceRecord, b: WorkspaceRecord): boolean {
  if (a.git?.repositoryId && b.git?.repositoryId) {
    return a.git.repositoryId === b.git.repositoryId;
  }
  if (a.worktree?.commonDir && b.worktree?.commonDir) {
    return a.worktree.commonDir === b.worktree.commonDir;
  }
  return false;
}

function parseValueFlags(
  args: string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { flags: Record<string, string>; bools: Set<string>; positional: string[] } | null {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (boolFlags.has(arg)) {
      bools.add(arg);
    } else if (valueFlags.has(arg)) {
      const value = args[i + 1];
      if (!value) return null;
      i += 1;
      flags[arg] = value;
    } else if (arg.startsWith("-")) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  return { flags, bools, positional };
}

export async function runWorktreeCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (hasGroupHelp(command, rest)) {
    io.out(WORKTREE_USAGE);
    return EXIT_OK;
  }
  const usage = () => emitUsage(io, WORKTREE_USAGE, rest);
  let json = false;
  try {
    if (command === "list") {
      const parsed = parseValueFlags(rest, new Set(["--workspace"]), new Set(["--json"]));
      if (!parsed || parsed.positional.length !== 0) return usage();
      json = parsed.bools.has("--json");
      const workspaceId = parsed.flags["--workspace"];
      const { workspaces } = await call<{ workspaces: WorkspaceRecord[] }>(io, "/api/workspaces");
      let items = workspaces.filter(isLinkedWorktree);
      if (workspaceId) {
        const anchor = workspaces.find((ws) => ws.id === workspaceId);
        if (!anchor) throw new CliError(`Workspace not found: ${workspaceId}`, { code: "workspace_not_found" });
        items = items.filter((ws) => sameRepository(anchor, ws));
      }
      if (json) {
        io.out(JSON.stringify(items));
      } else if (!items.length) {
        io.out("No worktrees.");
      } else {
        for (const item of items) io.out(worktreeLine(item));
      }
      return EXIT_OK;
    }

    if (command === "create") {
      const parsed = parseValueFlags(
        rest,
        new Set(["--workspace", "--branch", "--base", "--existing"]),
        new Set(["--json"]),
      );
      if (!parsed || parsed.positional.length !== 0) return usage();
      json = parsed.bools.has("--json");
      const workspaceId = parsed.flags["--workspace"];
      const branchName = parsed.flags["--branch"];
      const baseRef = parsed.flags["--base"];
      const existingBranch = parsed.flags["--existing"];
      if (!workspaceId) return usage();
      if (existingBranch && (branchName || baseRef)) return usage();
      const body: CreateWorktreeRequest = existingBranch
        ? { branch: { kind: "existing", name: existingBranch } }
        : {
            branch: {
              kind: "new",
              ...(branchName ? { name: branchName } : {}),
              ...(baseRef ? { base: baseRef } : {}),
            },
          };
      const result = await call<{ created: boolean; workspace: WorkspaceRecord; setup: WorktreeSetup }>(
        io,
        `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
        "POST",
        body,
      );
      if (json) {
        io.out(JSON.stringify(result));
      } else {
        io.out(worktreeLine(result.workspace));
      }
      return EXIT_OK;
    }

    if (command === "remove") {
      const parsed = parseValueFlags(
        rest,
        new Set(["--confirm", "--teardown"]),
        new Set(["--json", "--force"]),
      );
      if (!parsed || parsed.positional.length !== 1) return usage();
      json = parsed.bools.has("--json");
      const force = parsed.bools.has("--force");
      const confirm = parsed.flags["--confirm"];
      const teardownRaw = parsed.flags["--teardown"];
      if (teardownRaw !== undefined && teardownRaw !== "run" && teardownRaw !== "skip") return usage();
      const teardown = teardownRaw as TeardownDecision | undefined;
      const id = parsed.positional[0]!;

      // Verify the target is actually a linked worktree before archiving so main checkouts are protected.
      const { workspaces } = await call<{ workspaces: WorkspaceRecord[] }>(io, "/api/workspaces");
      const target = workspaces.find((ws) => ws.id === id);
      if (!target) {
        throw new CliError(`Workspace not found: ${id}`, { code: "workspace_not_found" });
      }
      if (!isLinkedWorktree(target)) {
        throw new CliError(`Workspace ${id} is not a linked worktree.`, { code: "not_a_worktree" });
      }

      let effectiveConfirm = confirm;
      let effectiveTeardown = teardown;
      if (force && !effectiveConfirm) {
        const removal = await call<WorkspaceRemoval>(
          io,
          `/api/workspaces/${encodeURIComponent(id)}/removal`,
        );
        effectiveConfirm = removal.confirmation;
        if (removal.teardown && !effectiveTeardown) {
          effectiveTeardown = "skip";
        }
      }
      const payload: Record<string, unknown> = {};
      if (effectiveConfirm) payload["confirm"] = effectiveConfirm;
      if (effectiveTeardown) payload["teardown"] = effectiveTeardown;
      const result = await call<{ status: string; removedFolder?: boolean }>(
        io,
        `/api/workspaces/${encodeURIComponent(id)}/archive`,
        "POST",
        payload,
      );
      if (json) {
        io.out(JSON.stringify(result));
      } else if (result.removedFolder === false) {
        io.out(`Archived ${oneLine(id)} (folder kept)`);
      } else {
        io.out(`Removed ${oneLine(id)}`);
      }
      return EXIT_OK;
    }

    return usage();
  } catch (error) {
    return emitError(io, error, json);
  }
}
