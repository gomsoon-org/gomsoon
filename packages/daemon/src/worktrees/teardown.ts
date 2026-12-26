import { spawn } from "node:child_process";
import type { WorkspaceRecord, WorkspaceRemoval } from "@gomsoon/protocol";
import { WorktreeError } from "./errors.js";
import { mainCheckout } from "./repository.js";
import { readCommands } from "./setup.js";

type Cleanup = NonNullable<WorkspaceRemoval["teardown"]>;

export async function planCleanup(record: Pick<WorkspaceRecord, "cwd" | "worktree">): Promise<Cleanup | undefined> {
  const attempt = record.worktree?.teardownAttempt;
  try {
    const own = await readCommands(record.cwd, "teardown");
    const source = own === undefined ? await mainCheckout(record.cwd) : undefined;
    const list = source ? await readCommands(source, "teardown") : own;
    if (attempt) {
      return { commands: list?.hash === attempt.hash ? list.commands : [], error: attempt.message };
    }
    return list ? { commands: list.commands } : undefined;
  } catch (error) {
    return { commands: [], error: attempt?.message ?? `Cannot read cleanup commands: ${(error as Error).message}` };
  }
}

/** Ignore output, including secrets. Report the command number and exit status instead. */
export async function runCleanup(cwd: string, commands: string[], env: NodeJS.ProcessEnv, shell: string) {
  const deadline = Date.now() + 60_000;
  for (const [index, command] of commands.entries()) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new WorktreeError("Cleanup timed out");
    const reason = await new Promise<string | null>((resolve) => {
      // Bound only the shell started here, even if it has installed a TERM trap.
      const child = spawn(shell, ["-ec", command], {
        cwd, env, stdio: "ignore", timeout, killSignal: "SIGKILL",
      });
      child.once("error", () => resolve("could not start"));
      child.once("exit", (code, signal) =>
        resolve(code === 0 && !child.killed ? null : child.killed ? "timed out" : signal ?? `exit ${code}`),
      );
    });
    if (reason) throw new WorktreeError(`Cleanup command ${index + 1} failed (${reason}). The folder was kept.`);
  }
}
