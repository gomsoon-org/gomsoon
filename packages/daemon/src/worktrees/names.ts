/** Branch names for worktrees created without one. */
import { randomInt } from "node:crypto";

const ADJECTIVES = [
  "amber", "brave", "bright", "calm", "clever", "cosmic", "crisp", "dapper", "eager", "fair",
  "fleet", "gentle", "glad", "golden", "hidden", "keen", "kind", "lively", "lucky", "mellow",
  "misty", "nimble", "noble", "quiet", "rapid", "rustic", "silver", "steady", "sunny", "tidy",
  "vivid", "warm",
];
const CAPITALS = [
  "accra", "amman", "bangkok", "beijing", "berlin", "bogota", "brasilia", "cairo",
  "canberra", "dakar", "hanoi", "havana", "kathmandu", "kingston", "lima", "lisbon",
  "london", "madrid", "manila", "nairobi", "ottawa", "paris", "quito", "rabat",
  "rome", "santiago", "seoul", "suva", "tokyo", "tunis", "vienna", "wellington",
];

export function randomBranchName(): string {
  return `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${CAPITALS[randomInt(CAPITALS.length)]}`;
}
