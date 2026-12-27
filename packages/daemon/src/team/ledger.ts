/**
 * One-shot requests that are carried out beside the record rather than inside
 * one change of it. They are written down, without any secret, so that a repeat
 * is known for one after a restart too.
 *
 * What grants something is written down first, and is never carried out twice:
 * a repeat with no known end is refused, to be asked anew. What only takes away
 * is carried out at once, and again where its end is not known.
 */
import { readFile } from "node:fs/promises";
import type { TeamRequest } from "@gomsoon/protocol";
import {
  committed, conclude, digestOf, intend, recorded, save, TeamError, transact, type Outcome, type TeamErrorCode,
} from "./journal.js";

const failureOf = (error: unknown): TeamErrorCode => (error instanceof TeamError ? error.code : "failed");

function replay<T>({ answer, failed }: Outcome<T>): T {
  if (failed) throw new TeamError(failed);
  if (answer === undefined) throw new TeamError("interrupted");
  return answer;
}

/**
 * Carries out a request that grants something. `keep` is what of the answer may
 * be written down, and so what a repeat is answered.
 */
export async function grantOnce<T>(
  share: string, member: string, request: TeamRequest, work: () => Promise<T>, keep: (answer: T) => unknown = (a) => a,
): Promise<T> {
  // Found or written down in one step, so that of two repeats only one goes on.
  const prior = await transact(share, (state) => {
    const found = recorded<T>(state, member, request);
    if (!found) intend(state, member, request);
    return found;
  });
  if (prior) return replay(prior);
  // Should this not be saved, a repeat finds no end and is refused.
  const end = (outcome: Outcome) =>
    transact(share, (state) => conclude(state, member, request, outcome)).catch(() => {});
  let answer: T;
  try {
    answer = await work();
  } catch (error) {
    await end({ failed: failureOf(error) });
    throw error;
  }
  await end({ answer: keep(answer) });
  return answer;
}

/** Carries out a request that only takes away. It is never held back by the record. */
export async function withdrawOnce<T>(
  share: string, member: string, request: TeamRequest, work: () => Promise<T>,
): Promise<T> {
  const state = committed(share);
  const prior = state && recorded<T>(state, member, request);
  if (prior?.answer !== undefined) return prior.answer;
  // The access goes first; what was asked is written down right behind it.
  const done = work();
  void transact(share, (next) => {
    if (!recorded(next, member, request)) intend(next, member, request);
  }).catch(() => {});
  const answer = await done;
  await transact(share, (next) => conclude(next, member, request, { answer })).catch(() => {});
  return answer;
}

interface Start extends Outcome<{ share: string; seq: number }> {
  request: string;
  digest: string;
}

let writing: Promise<unknown> = Promise.resolve();

/** Share starts come before any share has a record, so they have one of their own. */
export async function startOnce(
  file: string, request: TeamRequest, work: () => Promise<{ share: string; seq: number }>,
): Promise<{ share: string; seq: number }> {
  const digest = digestOf(request);
  /** Changes the list of starts as one step and returns once it is on disk. */
  const change = <T>(update: (starts: Start[]) => T): Promise<T> => {
    const next = writing.catch(() => {}).then(async () => {
      let starts: Start[];
      try {
        starts = JSON.parse(await readFile(file, "utf8")) as Start[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new TeamError("failed", { cause: error });
        starts = [];
      }
      const result = update(starts);
      await save(file, JSON.stringify(starts));
      return result;
    });
    writing = next;
    return next;
  };

  const prior = await change((starts) => {
    const found = starts.find((start) => start.request === request.request);
    if (!found) starts.push({ request: request.request, digest });
    else if (found.digest !== digest) throw new TeamError("invalid");
    return found;
  });
  if (prior) return replay(prior);
  const end = (outcome: Start) => change((starts) => {
    starts[starts.findIndex((start) => start.request === request.request)] = outcome;
  }).catch(() => {});
  let answer: { share: string; seq: number };
  try {
    answer = await work();
  } catch (error) {
    await end({ request: request.request, digest, failed: failureOf(error) });
    throw error;
  }
  await end({ request: request.request, digest, answer });
  return answer;
}
