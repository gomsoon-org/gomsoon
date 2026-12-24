/** Branch names for worktrees created without one. */
import { randomInt } from "node:crypto";

const FIRST = [
  "amber", "brave", "bright", "calm", "clever", "cosmic", "crisp", "dapper", "eager", "fair",
  "fleet", "gentle", "glad", "golden", "hidden", "keen", "kind", "lively", "lucky", "mellow",
  "misty", "nimble", "noble", "quiet", "rapid", "rustic", "silver", "steady", "sunny", "tidy",
  "vivid", "warm",
];
const SECOND = [
  "badger", "bay", "brook", "canyon", "cedar", "cloud", "comet", "cove", "crane", "delta",
  "dune", "falcon", "fern", "field", "finch", "forest", "fox", "harbor", "heron", "lake",
  "maple", "meadow", "moon", "otter", "owl", "peak", "pine", "reef", "river", "sparrow",
  "stone", "willow",
];

export function randomBranchName(): string {
  return `${FIRST[randomInt(FIRST.length)]}-${SECOND[randomInt(SECOND.length)]}`;
}
