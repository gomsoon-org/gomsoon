import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentNotifications, type NotificationPort, type TurnOutcome } from "./notifications.js";

/** Agents message each other at random while turns fail, stop, restart and get archived. */
const IDS = ["a", "b", "c", "d", "e"];
const MIXES = {
  plain: [],
  failures: ["fail"],
  restarts: ["restart"],
  stops: ["stop", "cancel"],
  archives: ["archive"],
  permissions: ["permission"],
  everything: ["fail", "restart", "stop", "cancel", "archive", "permission"],
};

function rngOf(seed: number) {
  let state = (seed * 2654435761) >>> 0 || 1;
  return (bound: number) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % bound;
  };
}

async function run(seed: number, faults: readonly string[], file: string): Promise<string[]> {
  const rng = rngOf(seed);
  const problems: string[] = [];
  const running = new Map<string, string>();
  const turns = new Map<string, Set<string>>();
  const archived = new Set<string>();
  const permissions = new Map<string, string[]>();
  const delivered = new Set<string>();
  const turnsEnded = new Map<string, number>();
  const toldAt = new Map<string, number>();
  // A second result for the same watcher needs the agent to have ended a turn since the first,
  // unless the first one said that it may continue.
  type Watched = { watcherId: string; agentId: string };
  type Report = (watch: Watched, turns: string[], headline: string, extra: string[]) => void;
  const prototype = AgentNotifications.prototype as unknown as { report: Report };
  const original = prototype.report;
  const spy = vi.spyOn(prototype, "report").mockImplementation(function (this: unknown, ...args) {
    const [{ watcherId, agentId }, , , extra] = args;
    const pair = `${watcherId} ${agentId}`;
    const ended = turnsEnded.get(agentId) ?? 0;
    if (toldAt.get(pair) === ended) problems.push(`repeated result ${pair}`);
    if (extra.some((line) => line.startsWith("It may continue"))) toldAt.delete(pair);
    else toldAt.set(pair, ended);
    original.apply(this, args);
  });
  let counter = 0;

  const begin = (agentId: string, turnId: string) => {
    running.set(agentId, turnId);
    turns.set(agentId, (turns.get(agentId) ?? new Set()).add(turnId));
  };
  const port: NotificationPort = {
    describe: (id) => ({
      title: id,
      provider: "x",
      lastReply: id,
      archived: archived.has(id),
      pendingPermissionIds: permissions.get(id) ?? [],
      startedTurnIds: turns.get(id) ?? new Set<string>(),
    }),
    isBusy: (id) => running.has(id),
    deliver: async (id, message) => {
      if (delivered.has(message.clientRequestId)) return void problems.push("same message twice");
      delivered.add(message.clientRequestId);
      begin(id, `turn-${message.clientRequestId}`);
    },
  };

  let center = await AgentNotifications.load(file, port);
  const finish = async (agentId: string, outcome: TurnOutcome) => {
    const turnId = running.get(agentId)!;
    running.delete(agentId);
    permissions.delete(agentId);
    turnsEnded.set(agentId, (turnsEnded.get(agentId) ?? 0) + 1);
    await center.turnFinished(agentId, turnId, outcome, "boom");
    await center.flush();
  };
  const pick = <T>(list: T[]): T | undefined => list[rng(Math.max(1, list.length))];
  const live = () => IDS.filter((id) => !archived.has(id));
  begin("a", "turn-user-0");

  let asked = 0;
  for (let step = 0; step < 25; step += 1) {
    const choice = rng(20);
    const busy = pick([...running.keys()]);
    if (choice < 8) {
      const target = pick(live().filter((id) => id !== busy && !running.has(id)));
      if (!busy || !target || asked > 7) continue;
      asked += 1;
      const turnId = `turn-task-${(counter += 1)}`;
      await center.watch({ watcherId: busy, agentId: target, turnId });
      begin(target, turnId);
      await center.answered(busy, target, turnId);
    } else if (choice < 14) {
      if (busy) await finish(busy, faults.includes("fail") && rng(5) === 0 ? "error" : "completed");
    } else if (choice === 14 && faults.includes("restart")) {
      running.clear();
      permissions.clear();
      for (const id of IDS) turnsEnded.set(id, (turnsEnded.get(id) ?? 0) + 1);
      center = await AgentNotifications.load(file, port);
      await center.reconcile();
    } else if (choice === 15 && faults.includes("stop")) {
      if (busy) await finish(busy, "cancelled");
    } else if (choice === 16 && faults.includes("cancel")) {
      const target = pick(live().filter((id) => id !== busy));
      if (!busy || !target) continue;
      await center.forget(busy, target);
      if (running.has(target)) await finish(target, "cancelled");
      await center.stop(target);
      await center.flush();
    } else if (choice === 17 && faults.includes("archive")) {
      const target = pick(live().filter((id) => id !== busy));
      if (!busy || !target || live().length <= 2) continue;
      await center.forget(busy, target);
      archived.add(target);
      if (running.has(target)) await finish(target, "cancelled");
      await center.archived(target);
      await center.flush();
    } else if (choice === 18 && faults.includes("permission") && busy) {
      const id = `perm-${(counter += 1)}`;
      permissions.set(busy, [id]);
      await center.permissionRequested(busy, { id, toolName: "Bash", summary: "run" });
      await center.flush();
      if (rng(2) === 0) permissions.delete(busy);
    }
  }

  // Let everything finish, then give each stopped chat the user's next message.
  const drain = async () => {
    for (let round = 0; round < 100 && running.size > 0; round += 1) {
      for (const agentId of [...running.keys()]) {
        if (running.has(agentId)) await finish(agentId, "completed");
      }
    }
    if (running.size > 0) problems.push("never settles");
  };
  const saved = async () =>
    JSON.parse(await readFile(file, "utf8").catch(() => '{"watches":[],"outbox":[],"held":[]}'));
  await drain();
  for (const held of (await saved()).held as string[]) {
    if (archived.has(held) || running.has(held)) continue;
    begin(held, `turn-user-${(counter += 1)}`);
    await drain();
  }
  const left = await saved();
  if (left.watches.length || left.outbox.length) {
    problems.push(`left waiting ${JSON.stringify([left.watches, left.outbox.length, left.held])}`);
  }
  spy.mockRestore();
  return problems;
}

describe("AgentNotifications with random agents", () => {
  it.each(Object.entries(MIXES))(
    "leaves nothing waiting and repeats no result: %s",
    async (_name, faults) => {
      const dir = await mkdtemp(join(tmpdir(), "gomsoon-random-"));
      try {
        for (let seed = 1; seed <= 400; seed += 1) {
          const problems = await run(seed, faults, join(dir, `${seed}.json`));
          expect({ seed, problems }).toEqual({ seed, problems: [] });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
