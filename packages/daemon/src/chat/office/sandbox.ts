import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_ATTACHMENT_BYTES } from "@gomsoon/protocol";
import { OfficePreviewError, type OfficeExtension, type OfficePreviewErrorCode } from "./errors.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_HTML_BYTES = Math.min(MAX_ATTACHMENT_BYTES, 16 * 1024 * 1024);
const SEATBELT_PATH = "/usr/bin/sandbox-exec";

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep));
}

function filterSafeReadDirs(dirs: readonly string[], homeDir: string): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    if (!dir || dir === "/" || containsPath(dir, homeDir)) continue;
    unique.add(dir);
  }
  return [...unique];
}

export function buildMacSeatbeltProfile(params: {
  homeDir: string;
  inputDir: string;
  outputDir: string;
  allowedReadDirs: readonly string[];
}): string {
  const safeExtra = filterSafeReadDirs(params.allowedReadDirs, params.homeDir);
  const reads = [params.inputDir, params.outputDir, ...safeExtra]
    .filter(Boolean)
    .map(dir => `  (subpath "${escapeSeatbeltString(dir)}")`)
    .join("\n");
  const home = escapeSeatbeltString(params.homeDir);
  const out = escapeSeatbeltString(params.outputDir);
  return `(version 1)
(allow default)
(deny network*)
(deny lsopen)
(deny appleevent-send)
(deny process-fork)
(deny process-info*)
(allow process-info* (target self))
(deny signal)
(allow signal (target self))
(deny sysctl-read (sysctl-name-prefix "kern.procargs"))
(deny mach-lookup)
(deny user-preference*)
(deny ipc-posix-shm*)
(deny file-read-xattr (subpath "${home}"))
(deny file-read-data
  (subpath "${home}")
  (subpath "/Users")
  (subpath "/opt")
  (subpath "/usr/local")
  (subpath "/Library")
  (subpath "/private/etc")
  (subpath "/private/var/folders")
  (subpath "/private/var/tmp")
  (subpath "/private/var/db")
  (subpath "/private/var/log")
  (subpath "/private/tmp")
  (subpath "/Applications")
  (subpath "/Volumes")
  (subpath "/Users/Shared")
  (regex #"^/dev/ttys[0-9]+$"))
(allow file-read-data
${reads})
(deny file-write*)
(allow file-write*
  (subpath "${out}")
  (literal "/dev/null")
  (literal "/dev/dtracehelper"))
`;
}

async function readBoundedRegularFile(filePath: string, expectedDirReal: string, maxBytes: number): Promise<string> {
  const actualReal = await realpath(filePath).catch(() => null);
  if (!actualReal || actualReal !== join(expectedDirReal, "preview.html")) {
    throw new OfficePreviewError(
      "office_conversion_failed",
      "Converted Office preview output failed safety validation.",
    );
  }
  const handle = await open(actualReal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new OfficePreviewError(
        "office_conversion_failed",
        "Converted Office preview output failed safety validation.",
      );
    }
    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

export function extractAsarArchivePath(targetPath: string): string | null {
  const marker = `${sep}app.asar${sep}`;
  const idx = targetPath.indexOf(marker);
  if (idx !== -1) return targetPath.slice(0, idx + `${sep}app.asar`.length);
  if (targetPath.endsWith(`${sep}app.asar`)) return targetPath;
  return null;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveWorkerScript(): { workerPath: string; packageRoot: string; workspaceRoot: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  // Running from dist/chat/office/sandbox.js or src/chat/office/sandbox.ts
  const packageRoot = resolve(here, "..", "..", "..");
  const workspaceRoot = resolve(packageRoot, "..", "..");
  const distWorker = join(packageRoot, "dist", "chat", "office", "worker.js");
  return { workerPath: distWorker, packageRoot, workspaceRoot };
}

function parseWorkerError(stderr: string, usedBwrap: boolean): OfficePreviewError {
  const lines = stderr.split(/\r?\n/);
  for (const line of lines) {
    const m = /^OFFICE_ERR:(office_runtime_unavailable|office_file_encrypted|office_conversion_failed):(.*)$/.exec(line.trim());
    if (m) {
      return new OfficePreviewError(m[1] as OfficePreviewErrorCode, m[2]!.trim() || "Unable to convert Office document.");
    }
  }
  if (usedBwrap && /bwrap:/i.test(stderr)) {
    return new OfficePreviewError(
      "office_runtime_unavailable",
      "OS sandbox runtime (bwrap) could not initialize an isolated namespace on this host.",
    );
  }
  return new OfficePreviewError("office_conversion_failed", "Unable to convert this Office document.");
}

export interface SandboxOptions {
  timeoutMs?: number;
  sandboxExecPath?: string;
  bwrapPath?: string;
  forcePlatform?: NodeJS.Platform;
  nodeExecPath?: string;
}

export async function runIsolatedOfficeWorker(
  buffer: Buffer,
  ext: OfficeExtension,
  fileName: string,
  options: SandboxOptions = {},
): Promise<string> {
  const platform = options.forcePlatform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const { workerPath, packageRoot, workspaceRoot } = resolveWorkerScript();

  try {
    accessSync(workerPath, constants.R_OK);
  } catch {
    throw new OfficePreviewError(
      "office_runtime_unavailable",
      "The isolated Office preview worker is not built or available on this host.",
    );
  }

  const sandboxExec = options.sandboxExecPath ?? SEATBELT_PATH;
  if (platform === "darwin" && !isExecutable(sandboxExec)) {
    throw new OfficePreviewError(
      "office_runtime_unavailable",
      "OS sandbox runtime (sandbox-exec) is not available on this Mac. Office conversion requires isolation.",
    );
  }

  const scratch = await mkdtemp(join(tmpdir(), "gomsoon-office-"));
  try {
    await chmod(scratch, 0o700);
    const inDir = join(scratch, "in");
    const outDir = join(scratch, "out");
    await mkdir(inDir, { mode: 0o700 });
    await mkdir(outDir, { mode: 0o700 });

    const inFile = join(inDir, `input.${ext}`);
    const outFile = join(outDir, "preview.html");
    await writeFile(inFile, buffer, { mode: 0o400 });

    const inReal = await realpath(inDir);
    const outReal = await realpath(outDir);
    const workerReal = await realpath(workerPath);
    const pkgReal = await realpath(packageRoot);
    const wsReal = await realpath(workspaceRoot).catch(() => pkgReal);
    const nodeDirReal = await realpath(dirname(nodeExec));
    const nodeRootReal = dirname(nodeDirReal);
    const homeReal = await realpath(homedir());
    const asarPath = extractAsarArchivePath(workerReal) ?? extractAsarArchivePath(pkgReal);

    const fsReadGrants = [inReal, pkgReal, wsReal];
    if (asarPath) {
      fsReadGrants.push(asarPath, `${asarPath}/*`, dirname(asarPath));
    }

    const nodeArgs = [
      "--max-old-space-size=256",
      "--permission",
      ...Array.from(new Set(fsReadGrants)).map(p => `--allow-fs-read=${p}`),
      `--allow-fs-write=${outReal}`,
      workerReal,
      join(inReal, `input.${ext}`),
      join(outReal, "preview.html"),
      ext,
      fileName,
    ];

    let cmd: string;
    let args: string[];
    let usedBwrap = false;

    if (platform === "darwin") {
      const profilePath = join(scratch, "office.sb");
      const seatbeltReadDirs = [pkgReal, wsReal, nodeRootReal, ...(asarPath ? [dirname(asarPath)] : [])];
      const profile = buildMacSeatbeltProfile({
        homeDir: homeReal,
        inputDir: inReal,
        outputDir: outReal,
        allowedReadDirs: seatbeltReadDirs,
      });
      await writeFile(profilePath, profile, { mode: 0o600 });
      cmd = sandboxExec;
      args = ["-f", profilePath, nodeExec, ...nodeArgs];
    } else {
      throw new OfficePreviewError(
        "office_runtime_unavailable",
        "Isolated Office document conversion is currently supported only on macOS.",
      );
    }

    const { code, stderr, timedOut } = await new Promise<{ code: number | null; stderr: string; timedOut: boolean }>(
      (resolveRun, rejectRun) => {
        const child = spawn(cmd, args, {
          cwd: outReal,
          stdio: ["ignore", "ignore", "pipe"],
          env: {
            PATH: "/usr/bin:/bin",
            HOME: outReal,
            TMPDIR: outReal,
            NODE_OPTIONS: "",
            ELECTRON_RUN_AS_NODE: "1",
          },
        });
        let settled = false;
        let stderrBuf = "";
        child.stderr?.on("data", chunk => {
          if (stderrBuf.length < 8192) stderrBuf += String(chunk);
        });
        const finish = (result: { code: number | null; stderr: string; timedOut: boolean }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveRun(result);
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          child.stderr?.destroy();
          finish({ code: null, stderr: stderrBuf, timedOut: true });
        }, timeoutMs);
        child.on("error", err => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectRun(err);
        });
        child.on("close", exitCode => {
          finish({ code: exitCode, stderr: stderrBuf, timedOut: false });
        });
      },
    );

    if (timedOut) {
      throw new OfficePreviewError(
        "office_conversion_failed",
        "Office document conversion timed out.",
      );
    }
    if (code !== 0) {
      throw parseWorkerError(stderr, usedBwrap);
    }
    return await readBoundedRegularFile(outFile, outReal, MAX_OUTPUT_HTML_BYTES);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
