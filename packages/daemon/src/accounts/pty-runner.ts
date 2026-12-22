import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveExecutablePath } from "../providers/launch-config.js";

const GRACEFUL_KILL_MS = 700;
const FORCE_KILL_MS = 350;
const EXIT_DRAIN_MS = 100;

// Python POSIX PTY bridge:
// - Runs with `-I` (isolated mode) to ignore PYTHONPATH/cwd hijacking.
// - Installs signal handlers BEFORE pty.fork() to prevent fork-window races.
// - Sets a wide TIOCSWINSZ (40x1000) so Ink/Node CLIs never wrap long OAuth URLs at 80 cols.
// - Terminates the child process group (SIGTERM -> 0.25s -> SIGKILL) on SIGTERM, SIGINT,
//   parent stdin EOF, or stdout BrokenPipeError, while giving clean EIO exits a grace window.
const PYTHON_PTY_BRIDGE = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time

argv = sys.argv[1:]
if not argv:
    sys.exit(2)

pid = None
terminate_at = None
force_killed = False

def request_terminate():
    global terminate_at
    if terminate_at is None:
        terminate_at = time.monotonic()
    if pid is not None and pid > 0:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass

def on_signal(signum, _frame):
    request_terminate()

signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGINT, on_signal)
signal.signal(signal.SIGHUP, on_signal)

pid, master_fd = pty.fork()
if pid == 0:
    try:
        os.execvpe(argv[0], argv, os.environ)
    except OSError as exc:
        sys.stderr.write(f"exec failed: {exc}\\n")
        os._exit(127)

try:
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 1000, 0, 0))
except OSError:
    pass

try:
    os.set_blocking(master_fd, False)
except OSError:
    pass

if terminate_at is not None:
    request_terminate()

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
stdin_open = True
pending_write = bytearray()
exit_status = None

def poll_child():
    global exit_status
    if exit_status is not None:
        return
    try:
        waited_pid, status = os.waitpid(pid, os.WNOHANG)
        if waited_pid == pid:
            exit_status = status
    except ChildProcessError:
        exit_status = 0

def escalate_kill_if_needed():
    global force_killed
    if terminate_at is not None and not force_killed:
        if time.monotonic() - terminate_at >= 0.25:
            force_killed = True
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass

while True:
    poll_child()
    escalate_kill_if_needed()

    read_fds = [master_fd]
    write_fds = [master_fd] if (pending_write and exit_status is None) else []
    if stdin_open and exit_status is None and len(pending_write) < 16384:
        read_fds.append(stdin_fd)

    try:
        ready_r, ready_w, _ = select.select(read_fds, write_fds, [], 0.05)
    except InterruptedError:
        continue
    except OSError:
        break

    if master_fd in ready_r:
        try:
            chunk = os.read(master_fd, 4096)
            if not chunk:
                break
            try:
                os.write(stdout_fd, chunk)
            except OSError:
                request_terminate()
                break
        except BlockingIOError:
            pass
        except OSError as exc:
            if exc.errno == errno.EIO:
                break
            break

    if stdin_fd in ready_r:
        try:
            data = os.read(stdin_fd, 4096)
            if not data:
                stdin_open = False
                request_terminate()
            else:
                pending_write.extend(data)
        except OSError:
            stdin_open = False
            request_terminate()

    if master_fd in ready_w and pending_write:
        try:
            written = os.write(master_fd, pending_write)
            del pending_write[:written]
        except BlockingIOError:
            pass
        except OSError:
            pending_write.clear()

    if exit_status is not None and (terminate_at is not None or master_fd not in ready_r):
        break

try:
    os.close(master_fd)
except OSError:
    pass

# Clean EIO exit gets a 2.0s grace period to flush files; explicit termination escalates after 0.5s.
wait_window = 0.5 if terminate_at is not None else 2.0
deadline = time.monotonic() + wait_window
while exit_status is None:
    poll_child()
    if exit_status is not None:
        break
    escalate_kill_if_needed()
    if time.monotonic() >= deadline:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        poll_child()
        break
    time.sleep(0.02)

# Always ensure no stray grandchildren remain in the PTY process group.
try:
    os.killpg(pid, signal.SIGKILL)
except OSError:
    pass

if exit_status is None:
    sys.exit(1)
if os.WIFEXITED(exit_status):
    sys.exit(os.WEXITSTATUS(exit_status))
if os.WIFSIGNALED(exit_status):
    sys.exit(128 + os.WTERMSIG(exit_status))
sys.exit(1)
`;

const ANSI_ESCAPE_RE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export interface InteractiveProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  usePty?: boolean;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
}

export interface InteractiveProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface InteractiveProcessHandle {
  readonly usesPty: boolean;
  readonly exited: Promise<InteractiveProcessExit>;
  write(input: string): boolean;
  kill(): Promise<void>;
}

const verifiedPythonByPath = new Map<string, string>();

function verifyPythonPtySupport(pythonPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      pythonPath,
      ["-I", "-c", "import pty, fcntl, termios"],
      { timeout: 1500 },
      (err) => resolve(!err),
    );
  });
}

async function findPython3(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (process.platform === "win32") return null;
  const pathKey = env["PATH"] ?? env["Path"] ?? "";
  const cached = verifiedPythonByPath.get(pathKey);
  if (cached) return cached;

  const candidates = new Set<string>();
  const fromPath = await resolveExecutablePath("python3", env);
  if (fromPath) candidates.add(fromPath);
  const systemPython = await resolveExecutablePath("/usr/bin/python3", env);
  if (systemPython) candidates.add(systemPython);

  for (const candidate of candidates) {
    if (await verifyPythonPtySupport(candidate)) {
      verifiedPythonByPath.set(pathKey, candidate);
      return candidate;
    }
  }
  return null;
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalProcessOrGroup(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
  killGroup: boolean,
): void {
  if (killGroup && child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

export async function spawnInteractiveProcess(
  options: InteractiveProcessOptions,
): Promise<InteractiveProcessHandle> {
  if (options.signal?.aborted) {
    throw new Error("Interactive process launch aborted before spawn");
  }

  const wantPty = options.usePty !== false && process.platform !== "win32";
  const python3 = wantPty ? await findPython3(options.env) : null;

  if (options.signal?.aborted) {
    throw new Error("Interactive process launch aborted before spawn");
  }

  const usesPty = Boolean(python3);
  const useDetachedGroup = !usesPty && process.platform !== "win32";

  const spawnCmd = usesPty ? python3! : options.command;
  const spawnArgs = usesPty
    ? ["-I", "-u", "-c", PYTHON_PTY_BRIDGE, options.command, ...options.args]
    : options.args;
  const spawnEnv = usesPty ? { ...options.env, COLUMNS: "1000" } : options.env;

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: options.cwd,
    env: spawnEnv,
    shell: false,
    detached: useDetachedGroup,
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  child.stdin.on("error", () => {
    // Ignore EPIPE when child exits before write finishes.
  });

  const emitChunk = (chunk: string) => {
    options.onOutput?.(chunk);
  };
  child.stdout.on("data", emitChunk);
  child.stderr.on("data", emitChunk);

  const exited = new Promise<InteractiveProcessExit>((resolve) => {
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      resolve({ code, signal });
    };
    child.once("error", () => finish(1, null));
    child.once("exit", (code, signal) => {
      drainTimer = setTimeout(() => {
        if (useDetachedGroup) {
          signalProcessOrGroup(child, "SIGKILL", true);
        }
        try {
          child.stdout.destroy();
        } catch {
          // ignore
        }
        try {
          child.stderr.destroy();
        } catch {
          // ignore
        }
        finish(code, signal);
      }, EXIT_DRAIN_MS);
      drainTimer.unref();
    });
    child.once("close", (code, signal) => finish(code, signal));
  });

  const kill = async (): Promise<void> => {
    if (hasExited(child)) {
      if (useDetachedGroup) {
        // Ensure any SIGTERM-ignoring grandchildren in the detached process group are terminated.
        signalProcessOrGroup(child, "SIGKILL", true);
      }
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, FORCE_KILL_MS);
          t.unref();
        }),
      ]);
      return;
    }

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    signalProcessOrGroup(child, "SIGTERM", useDetachedGroup);

    const waitGrace = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(resolve, GRACEFUL_KILL_MS, false);
        t.unref();
      }),
    ]);

    if (waitGrace || hasExited(child)) {
      if (useDetachedGroup) {
        signalProcessOrGroup(child, "SIGKILL", true);
      }
      return;
    }

    signalProcessOrGroup(child, "SIGKILL", useDetachedGroup);

    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, FORCE_KILL_MS);
        t.unref();
      }),
    ]);
  };

  return {
    usesPty,
    exited,
    write(input: string): boolean {
      if (hasExited(child) || child.stdin.destroyed || !child.stdin.writable) {
        return false;
      }
      child.stdin.write(input);
      return true;
    },
    kill,
  };
}
