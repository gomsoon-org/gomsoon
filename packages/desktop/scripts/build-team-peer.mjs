/**
 * Puts the team connection page beside its script. The compiler has already made
 * that script a module the page loads as it is, so it may import nothing.
 */
import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, "dist", "team", "transport.js");
if (/^\s*(import\b|export\s[^;]*\bfrom\b)/m.test(readFileSync(script, "utf8"))) {
  console.error("The team page's script may not import other modules");
  process.exit(1);
}
copyFileSync(join(root, "native", "team", "peer.html"), join(root, "dist", "team", "peer.html"));
