import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ChatSessionProvider } from "@gomsoon/protocol";
import { ProviderAdapterError } from "./errors.js";

const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const GRACEFUL_EXIT_MS = 400;
const FORCE_KILL_WAIT_MS = 400;

export interface NdjsonProcessOptions {
  provider: ChatSessionProvider;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface MessageWaiter {
  predicate: (message: Record<string, unknown>) => boolean;
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

export function hasChildExited(child: Pick<ChildProcessWithoutNullStreams, "exitCode" | "signalCode">): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export async function terminateChildProcess(
  child: ChildProcessWithoutNullStreams,
  gracefulMs = GRACEFUL_EXIT_MS,
): Promise<void> {
  if (hasChildExited(child)) {
    return;
  }

  try {
    child.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }

  const waitForExit = (timeoutMs: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (hasChildExited(child)) {
        resolve(true);
        return;
      }
      const onDone = () => {
        clearTimeout(timer);
        child.off("exit", onDone);
        child.off("close", onDone);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onDone);
        child.off("close", onDone);
        resolve(hasChildExited(child));
      }, timeoutMs);
      timer.unref();
      child.once("exit", onDone);
      child.once("close", onDone);
    });

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  if (await waitForExit(gracefulMs)) {
    return;
  }

  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
  await waitForExit(FORCE_KILL_WAIT_MS);
}

export function createTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();

  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;

  return {
    signal,
    cleanup: () => clearTimeout(timer),
  };
}

export class NdjsonProcessClient {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly provider: ChatSessionProvider;
  private readonly pendingRpc = new Map<number, PendingRpc>();
  private readonly messageWaiters: MessageWaiter[] = [];
  private readonly bufferedMessages: Record<string, unknown>[] = [];
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrText = "";
  private terminalError: ProviderAdapterError | null = null;

  constructor(options: NdjsonProcessOptions) {
    this.provider = options.provider;
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");

    // Guard against async EPIPE / ERR_STREAM_DESTROYED when a CLI exits before stdin finishes writing.
    this.child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED"
        ? "process_exit"
        : "protocol_error";
      this.failAll(
        new ProviderAdapterError({
          code,
          provider: this.provider,
          message: `Failed writing to '${this.provider}' stdin: ${err.message}`,
          stderr: this.stderrText.trim() || undefined,
          cause: err,
        }),
      );
    });

    this.child.stderr.on("data", (chunk: string) => {
      if (this.stderrText.length < MAX_STDERR_BYTES) {
        this.stderrText = (this.stderrText + chunk).slice(0, MAX_STDERR_BYTES);
      }
    });

    this.child.stdout.on("data", (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    this.child.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code === "ENOENT" ? "binary_not_found" : "spawn_error";
      this.failAll(
        new ProviderAdapterError({
          code,
          provider: this.provider,
          message: `Failed to start '${options.command}': ${err.message}`,
          stderr: this.stderrText.trim() || undefined,
          cause: err,
        }),
      );
    });

    this.child.once("close", (code, signal) => {
      const stderr = this.stderrText.trim() || undefined;
      const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      this.failAll(
        new ProviderAdapterError({
          code: "process_exit",
          provider: this.provider,
          message: `Provider '${this.provider}' CLI exited unexpectedly (${status})`,
          exitCode: code,
          stderr,
        }),
      );
    });
  }

  get stderr(): string {
    return this.stderrText.trim();
  }

  sendRaw(payload: Record<string, unknown>): void {
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new ProviderAdapterError({
        code: "process_exit",
        provider: this.provider,
        message: `Provider '${this.provider}' stdin is closed`,
        stderr: this.stderrText.trim() || undefined,
      });
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (!err) return;
      const nodeErr = err as NodeJS.ErrnoException;
      const code =
        nodeErr.code === "EPIPE" || nodeErr.code === "ERR_STREAM_DESTROYED"
          ? "process_exit"
          : "protocol_error";
      this.failAll(
        new ProviderAdapterError({
          code,
          provider: this.provider,
          message: `Failed writing to '${this.provider}' stdin: ${err.message}`,
          stderr: this.stderrText.trim() || undefined,
          cause: err,
        }),
      );
    });
  }

  notify(method: string, params?: unknown, jsonrpc?: "2.0"): void {
    const message: Record<string, unknown> = { method };
    if (jsonrpc) {
      message["jsonrpc"] = jsonrpc;
    }
    if (params !== undefined) {
      message["params"] = params;
    }
    this.sendRaw(message);
  }

  request(
    method: string,
    params?: unknown,
    options: { signal?: AbortSignal; jsonrpc?: "2.0" } = {},
  ): Promise<unknown> {
    if (this.terminalError) {
      return Promise.reject(this.terminalError);
    }
    if (options.signal?.aborted) {
      return Promise.reject(this.toTimeoutError(options.signal.reason));
    }

    const id = this.nextRequestId++;
    const payload: Record<string, unknown> = { id, method };
    if (options.jsonrpc) {
      payload["jsonrpc"] = options.jsonrpc;
    }
    if (params !== undefined) {
      payload["params"] = params;
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pendingRpc.delete(id);
        reject(this.toTimeoutError(options.signal?.reason));
      };

      this.pendingRpc.set(id, {
        resolve: (value) => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          options.signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });

      options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        this.sendRaw(payload);
      } catch (err) {
        this.pendingRpc.delete(id);
        options.signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitForMessage(
    predicate: (message: Record<string, unknown>) => boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const existingIndex = this.bufferedMessages.findIndex(predicate);
    if (existingIndex !== -1) {
      const [found] = this.bufferedMessages.splice(existingIndex, 1);
      return Promise.resolve(found!);
    }
    if (this.terminalError) {
      return Promise.reject(this.terminalError);
    }
    if (signal?.aborted) {
      return Promise.reject(this.toTimeoutError(signal.reason));
    }

    return new Promise((resolve, reject) => {
      const waiter: MessageWaiter = {
        predicate,
        resolve: (msg) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(msg);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = this.messageWaiters.indexOf(waiter);
        if (idx !== -1) {
          this.messageWaiters.splice(idx, 1);
        }
        reject(this.toTimeoutError(signal?.reason));
      };

      this.messageWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async close(): Promise<void> {
    await terminateChildProcess(this.child);
  }

  private toTimeoutError(reason: unknown): ProviderAdapterError {
    if (reason instanceof ProviderAdapterError) {
      return reason;
    }
    const detail =
      reason instanceof Error && reason.message.trim().length > 0
        ? reason.message
        : `Provider '${this.provider}' CLI discovery timed out`;
    return new ProviderAdapterError({
      code: "timeout",
      provider: this.provider,
      message: detail,
      stderr: this.stderrText.trim() || undefined,
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDOUT_LINE_BYTES) {
      this.stdoutBuffer = "";
      this.failAll(
        new ProviderAdapterError({
          code: "protocol_error",
          provider: this.provider,
          message: `Provider '${this.provider}' stdout line exceeded ${MAX_STDOUT_LINE_BYTES} bytes`,
        }),
      );
      return;
    }

    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Ignore stray non-JSON startup notices on stdout.
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      this.dispatchMessage(parsed as Record<string, unknown>);
    }
  }

  private dispatchMessage(message: Record<string, unknown>): void {
    if (
      typeof message["id"] === "number" &&
      !("method" in message) &&
      this.pendingRpc.has(message["id"])
    ) {
      const pending = this.pendingRpc.get(message["id"])!;
      this.pendingRpc.delete(message["id"]);
      if (message["error"] !== undefined && message["error"] !== null) {
        const errObj =
          typeof message["error"] === "object"
            ? (message["error"] as Record<string, unknown>)
            : undefined;
        const msg =
          typeof errObj?.["message"] === "string"
            ? errObj["message"]
            : `RPC error from '${this.provider}'`;
        pending.reject(
          new ProviderAdapterError({
            code: "protocol_error",
            provider: this.provider,
            message: msg,
            stderr: this.stderrText.trim() || undefined,
            rpcCode: typeof errObj?.["code"] === "number" ? errObj["code"] : undefined,
          }),
        );
        return;
      }
      pending.resolve(message["result"]);
      return;
    }

    const waiterIndex = this.messageWaiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex !== -1) {
      const [waiter] = this.messageWaiters.splice(waiterIndex, 1);
      waiter!.resolve(message);
      return;
    }

    this.bufferedMessages.push(message);
  }

  private failAll(error: ProviderAdapterError): void {
    if (this.terminalError) {
      return;
    }
    this.terminalError = error;

    for (const pending of this.pendingRpc.values()) {
      pending.reject(error);
    }
    this.pendingRpc.clear();

    for (const waiter of this.messageWaiters.splice(0)) {
      waiter.reject(error);
    }
  }
}
