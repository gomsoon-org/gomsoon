import { execFile } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { ModelDescriptorSchema, type ModelDescriptor } from "@gomsoon/protocol";
import { ACCOUNT_DIR_ENV_KEY } from "../accounts/env-hygiene.js";
import { ProviderAdapterError } from "./errors.js";
import {
  composeAgentSystemPrompt,
  createProviderEnv,
  resolveExecutablePath,
  resolveProviderCommand,
} from "./launch-config.js";
import { createTimeoutSignal } from "./ndjson-rpc.js";
import type {
  BuildProviderLaunchOptions,
  ProviderAccountLaunchOverride,
  ProviderAdapter,
  ProviderDiscoveryOptions,
  ProviderDiscoveryResult,
  ProviderLaunchSpec,
} from "./types.js";

export const ANTIGRAVITY_SIGN_IN_MESSAGE =
  "Antigravity is not signed in. Run `agy` in a terminal to sign in, then try again.";

// agy rounds down to whole seconds. Both managed and standalone turns need this margin.
export const AGY_RESET_SLACK_MS = 2_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const EFFORT_LABEL = new RegExp(`\\((${EFFORTS.join("|")})\\)$`, "i");
const EFFORT_SUFFIX = new RegExp(`-(?:${EFFORTS.join("|")})$`);

export function isAgySignedOut(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /authentication required|please sign in|not signed in/i.test(message);
}

export const DEFAULT_AGY_VERIFICATION_ERROR = "Verify your account to continue.";

const AGY_VERIFICATION_RE =
  /eligibility check failed|not eligible for antigravity|verify your account to continue|\bVALIDATION_REQUIRED\b/i;

export function isAgyVerificationRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return AGY_VERIFICATION_RE.test(message);
}

export function formatAgyVerificationError(raw: string): string {
  if (/verify your account to continue/i.test(raw)) {
    return DEFAULT_AGY_VERIFICATION_ERROR;
  }
  if (/not eligible for antigravity|eligibility check failed/i.test(raw)) {
    return "Account is not eligible for Antigravity. Verify your account to continue.";
  }
  return "Account verification required.";
}

/**
 * `agy` does not say which effort a model runs at, and an ID needs one. It lists its own models with
 * the usual effort first; a list that just goes up says nothing, so that one gets the middle.
 */
function usualEffort(listed: readonly string[]): string | undefined {
  const goesUp = listed.every(
    (level, i) => i === 0 || EFFORTS.indexOf(level) > EFFORTS.indexOf(listed[i - 1]!),
  );
  return listed.length > 1 && goesUp && listed.includes("medium") ? "medium" : listed[0];
}

/**
 * `agy models` prints one `<id>\t<label>` line for every effort of every model. The first model is
 * the one a new session starts with.
 */
export function parseAgyModels(stdout: string): ModelDescriptor[] {
  const models = new Map<string, { label: string; levels: string[]; names: Map<string, string> }>();
  for (const line of stdout.split("\n")) {
    const [id, label] = line.split("\t").map((part) => part.trim());
    if (!id || !label) continue;
    const name = EFFORT_LABEL.exec(label)?.[1];
    const effort = name?.toLowerCase();
    const isVariant = effort !== undefined && id.endsWith(`-${effort}`);
    const baseId = isVariant ? id.slice(0, -(effort.length + 1)) : id;
    const model = models.get(baseId) ?? {
      label: isVariant ? label.replace(EFFORT_LABEL, "").trim() : label,
      levels: [],
      names: new Map<string, string>(),
    };
    if (isVariant && name) {
      model.levels.push(effort);
      model.names.set(effort, name);
    }
    models.set(baseId, model);
  }

  return [...models].map(([id, { label, levels, names }], index) =>
    ModelDescriptorSchema.parse({
      id,
      label,
      provider: "antigravity",
      isDefault: index === 0,
      defaultReasoningLevel: usualEffort(levels),
      supportsReasoningEffort: levels.length > 0,
      reasoningLabels: Object.fromEntries(names),
      reasoningLevels: [...levels].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b)),
    }),
  );
}

/** agy has no separate effort setting in ACP: each effort of a model is its own model ID. */
export function agyBaseModel(model?: string) {
  return model?.replace(EFFORT_SUFFIX, "");
}

export function agyModelId(model?: string, effort?: string): string | undefined {
  if (!model || !effort) return model;
  return `${agyBaseModel(model)}-${effort}`;
}

export interface AgyQuotaNotice {
  message: string;
  resetsInMs: number | null;
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000, ms: 1 };

/**
 * Reads a quota refusal, such as "Individual quota reached. … Resets in 122h23m4s." Other limits, such
 * as one on tokens, read alike, so only agy's reset time or the API's own code makes it a quota.
 */
export function readAgyQuota(message: string): AgyQuotaNotice | null {
  const duration = /resets in\s+((?:\d+(?:\.\d+)?(?:ms|[dhms]))+)/i.exec(message)?.[1];
  let resetsInMs: number | null = null;
  for (const [, amount, unit] of duration?.matchAll(/(\d+(?:\.\d+)?)(ms|[dhms])/gi) ?? []) {
    resetsInMs = (resetsInMs ?? 0) + Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
  }
  const exhausted = /RESOURCE_EXHAUSTED/i.test(message);
  const reached = /\b(?:quota|limit) (?:reached|exceeded)\b/i.test(message);
  if (!exhausted && !(reached && resetsInMs !== null)) return null;
  return { message: message.trim(), resetsInMs };
}

/**
 * Over ACP, agy reports a quota refusal as an ordinary message chunk: one line starting with "⚠",
 * followed by a normal end of turn.
 */
export function parseAgyQuotaNotice(chunk: string): AgyQuotaNotice | null {
  const text = chunk.trim();
  if (!text.startsWith("⚠") || text.includes("\n")) return null;
  const notice = readAgyQuota(text.slice(1));
  return notice && notice.resetsInMs !== null ? notice : null;
}

/**
 * Tools of a turn inherit its HOME, so an additional account gets the user's own one, like the default
 * login. agy still signs in from the account folder, which agyAcpArgs names.
 */
export function agyTurnEnv(
  env: Record<string, string>,
  account: ProviderAccountLaunchOverride | undefined,
  hostHome: string | undefined,
): Record<string, string> {
  if (account?.kind !== "isolated" || !account.agyHome) return env;
  return {
    ...env,
    HOME: account.customUserHome ?? hostHome ?? homedir(),
    [ACCOUNT_DIR_ENV_KEY]: account.agyHome,
  };
}

/** Never attach a managed account to the shared CLI server. */
export function agyAcpArgs(account?: ProviderAccountLaunchOverride, login = false): string[] {
  if (account?.kind === "isolated" && !account.agyHome) {
    throw new Error("Missing isolated Antigravity home");
  }
  return [
    ...(account ? ["--no-server"] : []),
    "acp",
    login ? "--login" : "--stdio",
    ...(account?.agyHome
      ? ["--gemini-dir", join(account.agyHome, ".gemini"), "--app-data-dir", "antigravity-cli"]
      : []),
  ];
}

export class AntigravityProviderAdapter implements ProviderAdapter {
  readonly id = "antigravity" as const;

  async discoverModels(options: ProviderDiscoveryOptions): Promise<ProviderDiscoveryResult> {
    const command = resolveProviderCommand("antigravity", options.config);
    const env = createProviderEnv("antigravity", options.config, {
      baseEnv: options.baseEnv,
      account: options.account,
      overlays: [
        { NO_BROWSER: "true" },
        options.account?.agyHome ? { HOME: options.account.agyHome } : undefined,
      ],
    });
    const binaryPath = await resolveExecutablePath(command.binary, env);
    if (!binaryPath) {
      throw new ProviderAdapterError({
        code: "binary_not_found",
        provider: "antigravity",
        message: `Executable '${command.binary}' not found`,
      });
    }

    const { signal, cleanup } = createTimeoutSignal(
      options.timeoutMs ?? options.config.catalogRefreshTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
      options.signal,
    );
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          binaryPath,
          [...command.prefixArgs, ...(options.account ? ["--no-server"] : []), "models"],
          { cwd: options.cwd ?? tmpdir(), env, signal },
          (error, out, stderr) => {
            if (!error) return resolve(out);
            const signedOut = isAgySignedOut(`${out}\n${stderr}`);
            reject(
              new ProviderAdapterError({
                code: signal.aborted ? "timeout" : "process_exit",
                provider: "antigravity",
                message: signedOut
                  ? ANTIGRAVITY_SIGN_IN_MESSAGE
                  : `'${command.binary} models' failed`,
                stderr: stderr.trim() || undefined,
                cause: error,
              }),
            );
          },
        );
        child.stdin?.end();
      });
      const models = parseAgyModels(stdout);
      if (models.length === 0) {
        throw new ProviderAdapterError({
          code: "catalog_parse_error",
          provider: "antigravity",
          message: `'${command.binary} models' listed no models`,
        });
      }
      return { binaryPath, models };
    } finally {
      cleanup();
    }
  }

  buildLaunchSpec(options: BuildProviderLaunchOptions): ProviderLaunchSpec {
    const command = resolveProviderCommand("antigravity", options.config);
    const env = createProviderEnv("antigravity", options.config, { baseEnv: options.baseEnv, account: options.account });
    const reasoningEffort = options.reasoningEffort ?? options.profile?.reasoningEffort;
    const model = agyModelId(options.model ?? options.profile?.model, reasoningEffort);
    const modeId = options.modeId ?? options.profile?.modeId;
    const composedSystemPrompt = composeAgentSystemPrompt({
      systemPrompt: options.systemPrompt ?? options.profile?.systemPrompt,
      profileAppendSystemPrompt: options.profile?.appendSystemPrompt,
      daemonAppendSystemPrompt: options.config.appendSystemPrompt,
      extraAppendSystemPrompt: options.appendSystemPrompt,
    });

    return {
      provider: "antigravity",
      command: command.binary,
      accountId: options.account?.accountId,
      args: [...command.prefixArgs, ...agyAcpArgs(options.account)],
      env,
      model,
      modeId,
      reasoningEffort,
      composedSystemPrompt,
      supportsAppendSystemPrompt: false,
      systemPromptDelivery: "prepend_first_prompt",
      profileId: options.profile?.id,
      protocolParams: {
        ...(model ? { model } : {}),
        ...(modeId ? { modeId } : {}),
        ...(composedSystemPrompt ? { initialPromptPrefix: composedSystemPrompt } : {}),
        ...(options.profile?.options ? { options: options.profile.options } : {}),
      },
    };
  }
}
