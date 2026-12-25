import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

const MAX_BYTES = 1_000_000;

/**
 * Also writes what the app and the daemon in it report as errors and warnings to a file, because a
 * packaged app has no console to look at. Only the user can read it. Once it is full it becomes the
 * old one, and the old one before it is dropped. Returns a function that ends this.
 */
export function logToFile(folder: string, maxBytes = MAX_BYTES): () => void {
  const file = join(folder, "gomsoon.log");
  /** Null until the file is there. */
  let size: number | null = null;
  const open = (): number => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    // Created here, so that a file from elsewhere is made private before anything is added.
    appendFileSync(file, "", { mode: 0o600 });
    chmodSync(file, 0o600);
    return statSync(file).size;
  };

  const write = (level: string, args: unknown[]) => {
    const text = Buffer.from(`${new Date().toISOString()} ${level} ${format(...args)}`);
    const line = Buffer.concat([text.subarray(0, maxBytes - 1), Buffer.from("\n")]);
    try {
      size ??= open();
      if (size > 0 && size + line.length > maxBytes) {
        renameSync(file, join(folder, "gomsoon.old.log"));
        size = 0;
      }
      appendFileSync(file, line, { mode: 0o600 });
      size += line.length;
    } catch {
      // Such as a full disk. The app runs without a log as well as with one, and tries again.
      size = null;
    }
  };

  const { error, warn } = console;
  console.error = (...args: unknown[]) => {
    error.apply(console, args);
    write("error", args);
  };
  console.warn = (...args: unknown[]) => {
    warn.apply(console, args);
    write("warn", args);
  };
  const crashed = (reason: Error) => write("crash", [reason]);
  process.on("uncaughtExceptionMonitor", crashed);
  return () => {
    Object.assign(console, { error, warn });
    process.off("uncaughtExceptionMonitor", crashed);
  };
}
