/**
 * Puts the `gomsoon` command in `<home>/bin`, pointing at the program that is running now, and
 * notes which port it listens on. Written at every start, so an update or a move is picked up.
 */
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivateJsonAtomic } from "../relay/private-files.js";

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function installCli(input: { homeDir: string; port: number }): Promise<void> {
  await writePrivateJsonAtomic(join(input.homeDir, "daemon.json"), { port: input.port });
  if (process.platform === "win32") return;
  const script = [
    "#!/bin/sh",
    "# Written by Gomsoon each time it starts.",
    `[ -n "$GOMSOON_HOME" ] || GOMSOON_HOME=${quoted(input.homeDir)}`,
    "export GOMSOON_HOME",
    // The app's own executable runs scripts as plain Node with this set; Node ignores it.
    `ELECTRON_RUN_AS_NODE=1 exec ${quoted(process.execPath)} ${quoted(
      fileURLToPath(new URL("./main.js", import.meta.url)),
    )} "$@"`,
    "",
  ].join("\n");
  const bin = join(input.homeDir, "bin");
  await mkdir(bin, { recursive: true });
  const temporary = join(bin, `gomsoon.${process.pid}.tmp`);
  await writeFile(temporary, script, { mode: 0o700 });
  await chmod(temporary, 0o700);
  await rename(temporary, join(bin, "gomsoon"));
}
