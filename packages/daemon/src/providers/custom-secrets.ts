import { execFileSync } from "node:child_process";

const KEYCHAIN_SERVICE = "com.gomsoon.custom-agent";
const KEYCHAIN_TIMEOUT_MS = 5_000;
const ENCODING_PREFIX = "v1:";
const SAFE_ACCOUNT_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const ERR_SEC_ITEM_NOT_FOUND = 44;

export interface KeychainRef {
  $keychain: string;
}

export function isKeychainRef(value: unknown): value is KeychainRef {
  return (
    typeof value === "object" &&
    value !== null &&
    "$keychain" in value &&
    typeof (value as { $keychain: unknown }).$keychain === "string" &&
    SAFE_ACCOUNT_RE.test((value as { $keychain: string }).$keychain)
  );
}

export function keychainAccountFor(agentId: string, envKey: string): string {
  const account = `${agentId}:${envKey}`;
  if (!SAFE_ACCOUNT_RE.test(account)) {
    throw new Error("Invalid Keychain account identifier");
  }
  return account;
}

export interface CustomAgentSecretStore {
  readonly available: boolean;
  get(account: string): string | null;
  set(account: string, secret: string): void;
  delete(account: string): void;
}

export type SecurityRunner = (args: string[], input?: string) => string;

const defaultSecurityRunner: SecurityRunner = (args, input) =>
  execFileSync("/usr/bin/security", args, {
    encoding: "utf8",
    input,
    timeout: KEYCHAIN_TIMEOUT_MS,
    stdio: ["pipe", "pipe", "pipe"],
  });

function encodeSecret(secret: string): string {
  return ENCODING_PREFIX + Buffer.from(secret, "utf8").toString("hex");
}

function decodeSecret(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(ENCODING_PREFIX)) {
    return Buffer.from(trimmed.slice(ENCODING_PREFIX.length), "hex").toString("utf8");
  }
  return trimmed;
}

function isItemNotFound(error: unknown): boolean {
  const err = error as { status?: number; stderr?: string | Buffer; message?: string };
  if (err.status === ERR_SEC_ITEM_NOT_FOUND) return true;
  const text = `${err.stderr ?? ""} ${err.message ?? ""}`;
  return /could not be found in the keychain/i.test(text);
}

export class MacOsKeychainSecretStore implements CustomAgentSecretStore {
  readonly available: boolean;
  private readonly run: SecurityRunner;

  constructor(options: { platform?: NodeJS.Platform; run?: SecurityRunner } = {}) {
    this.available = (options.platform ?? process.platform) === "darwin";
    this.run = options.run ?? defaultSecurityRunner;
  }

  get(account: string): string | null {
    if (!this.available) return null;
    if (!SAFE_ACCOUNT_RE.test(account)) throw new Error("Invalid Keychain account identifier");
    try {
      const out = this.run(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
      return decodeSecret(out);
    } catch (error) {
      if (isItemNotFound(error)) return null;
      throw new Error("Could not read secret from macOS Keychain. Unlock your Keychain and try again.");
    }
  }

  set(account: string, secret: string): void {
    if (!this.available) {
      throw new Error("macOS Keychain is unavailable on this host.");
    }
    if (!SAFE_ACCOUNT_RE.test(account)) throw new Error("Invalid Keychain account identifier");
    const encoded = encodeSecret(secret);
    // Use interactive mode over stdin so secrets never appear in process arguments.
    const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${encoded}\n`;
    try {
      this.run(["-i"], command);
    } catch {
      throw new Error("Could not save secret to macOS Keychain. Unlock your Keychain and try again.");
    }
    // Verify by reading back: `security -i` can exit 0 on subcommand failure or truncate overly long lines.
    let verified: string | null;
    try {
      verified = this.get(account);
    } catch {
      throw new Error("Could not verify secret in macOS Keychain. Unlock your Keychain and try again.");
    }
    if (verified !== secret) {
      throw new Error("Could not verify secret written to macOS Keychain.");
    }
  }

  delete(account: string): void {
    if (!this.available) return;
    if (!SAFE_ACCOUNT_RE.test(account)) return;
    try {
      this.run(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]);
    } catch (error) {
      if (isItemNotFound(error)) return;
      console.warn(`[gomsoon] could not remove old Keychain entry for ${account}`);
    }
  }
}

export function createMemorySecretStore(): CustomAgentSecretStore {
  const entries = new Map<string, string>();
  return {
    available: true,
    get(account) {
      return entries.get(account) ?? null;
    },
    set(account, secret) {
      entries.set(account, secret);
    },
    delete(account) {
      entries.delete(account);
    },
  };
}
