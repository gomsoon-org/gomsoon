/** Compiles the macOS helper the app loads. Elsewhere there is nothing to build. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") process.exit(0);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const headers = join(dirname(process.execPath), "..", "include", "node");
if (!existsSync(join(headers, "node_api.h"))) {
  console.error(`node_api.h not found in ${headers}`);
  process.exit(1);
}
const outDir = join(root, "dist", "native");
mkdirSync(outDir, { recursive: true });
execFileSync(
  "clang++",
  [
    "-ObjC++",
    "-fobjc-arc",
    "-bundle",
    "-undefined",
    "dynamic_lookup",
    // Both kinds of Mac, so that either release build can be made on either.
    "-arch",
    "arm64",
    "-arch",
    "x86_64",
    "-mmacosx-version-min=13.0",
    "-I",
    headers,
    "-framework",
    "Foundation",
    "-framework",
    "UserNotifications",
    "-o",
    join(outDir, "notification-permission.node"),
    join(root, "native", "notification-permission.mm"),
  ],
  { stdio: "inherit" },
);

await import("./build-team-guest.mjs");
