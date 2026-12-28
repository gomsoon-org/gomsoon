import type {
  ProviderErrorCode,
  ChatSessionProvider,
  ProviderStatusError,
} from "@gomsoon/protocol";

export interface ProviderAdapterErrorOptions {
  code: ProviderErrorCode;
  provider: ChatSessionProvider;
  message: string;
  exitCode?: number | null;
  stderr?: string;
  rpcCode?: number;
  cause?: unknown;
}

export class ProviderAdapterError extends Error {
  readonly code: ProviderErrorCode;
  readonly provider: ChatSessionProvider;
  readonly exitCode: number | null | undefined;
  readonly stderr: string | undefined;
  readonly rpcCode: number | undefined;

  constructor(options: ProviderAdapterErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderAdapterError";
    this.code = options.code;
    this.provider = options.provider;
    this.exitCode = options.exitCode;
    this.stderr = options.stderr;
    this.rpcCode = options.rpcCode;
  }

  toStatusError(): ProviderStatusError {
    const statusError: ProviderStatusError = {
      code: this.code,
      message: this.message,
    };
    if (this.exitCode !== undefined) {
      statusError.exitCode = this.exitCode;
    }
    if (this.stderr && this.stderr.length > 0) {
      statusError.stderr = this.stderr;
    }
    return statusError;
  }
}

const MIN_REDACT_SECRET_LENGTH = 6;

export function redactSecrets(
  text: string,
  secretValues: readonly string[],
): string {
  if (text.length === 0 || secretValues.length === 0) {
    return text;
  }

  const candidates = [...new Set(secretValues)]
    .filter((value) => value.length >= MIN_REDACT_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);

  let redacted = text;
  for (const secret of candidates) {
    if (redacted.includes(secret)) {
      redacted = redacted.split(secret).join("[REDACTED]");
    }
  }
  return redacted;
}

export function toProviderStatusError(
  provider: ChatSessionProvider,
  error: unknown,
  secretValues: readonly string[] = [],
): ProviderStatusError {
  const statusError: ProviderStatusError =
    error instanceof ProviderAdapterError
      ? error.toStatusError()
      : {
          code: "protocol_error",
          message:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : `Provider '${provider}' failed unexpectedly`,
        };

  if (secretValues.length === 0) {
    return statusError;
  }

  return {
    ...statusError,
    message: redactSecrets(statusError.message, secretValues),
    ...(statusError.stderr !== undefined
      ? { stderr: redactSecrets(statusError.stderr, secretValues) }
      : {}),
  };
}
