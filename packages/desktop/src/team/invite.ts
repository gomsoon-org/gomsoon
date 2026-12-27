/**
 * What binds an invitation to a host and a device: the link, the device's key,
 * and the proof that the key's holder is at this end of this connection.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { TeamIdSchema } from "@gomsoon/protocol";

/**
 * `host` is the hash of the host's device key, which nothing else may stand in
 * for. `label` is what the host gave one member to be answered by on return.
 */
export type TeamLink = { route: string; share: string; host: string } &
  ({ invite: string; secret: string } | { label: string });

/** Whether a link is for a team. Anything else is left to the personal path. */
export function linkKind(url: string): "team" | "other" {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  return parsed?.protocol === "gomsoon:" && parsed.host.toLowerCase() === "team" ? "team" : "other";
}

const isId = (value: string) => TeamIdSchema.safeParse(value).success;
const FIELDS: Record<string, (value: string) => boolean> = {
  v: (value) => value === "1",
  route: (value) => /^rt-[a-z2-7]{52}$/.test(value),
  share: isId,
  host: (value) => /^[0-9a-f]{64}$/.test(value),
  invite: isId,
  secret: (value) => /^[A-Za-z0-9_-]{32,128}$/.test(value),
  label: isId,
};

/** Everything is after the `#`, so that no server is ever sent any of it. */
export function formatTeamLink(link: TeamLink): string {
  return `gomsoon://team#${new URLSearchParams({ v: "1", ...link })}`;
}

export function parseTeamLink(url: string): TeamLink | undefined {
  if (linkKind(url) !== "team") return;
  const parsed = new URL(url);
  if (parsed.pathname.replace("/", "") !== "" || parsed.search !== "") return;
  const entries = [...new URLSearchParams(parsed.hash.slice(1))];
  const fields = Object.fromEntries(entries);
  if (entries.length !== Object.keys(fields).length) return;
  if (!entries.every(([name, value]) => Object.hasOwn(FIELDS, name) && FIELDS[name]!(value))) return;
  const names = Object.keys(fields).sort().join();
  if (names !== "host,invite,route,secret,share,v" && names !== "host,label,route,share,v") return;
  const { v: _, ...link } = fields;
  return link as TeamLink;
}

export interface DeviceIdentity {
  /** The hash of the public key, which is what a membership names. */
  id: string;
  key: string;
  sign(data: Buffer): string;
}

const idOf = (spki: Buffer) => createHash("sha256").update(spki).digest("hex");

export function identityOf(key: KeyObject): DeviceIdentity {
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  return {
    id: idOf(spki),
    key: spki.toString("base64url"),
    sign: (data) => sign(null, data, key).toString("base64url"),
  };
}

/** The hash of the certificate that a description says its side will use. */
export function fingerprintOf(sdp: string): string | undefined {
  const lines = sdp.split(/\r?\n/).filter((line) => line.startsWith("a=fingerprint:"));
  // With a second line, what gets signed might not be what the connection checks.
  if (lines.length !== 1) return;
  return /^a=fingerprint:sha-256 ((?:[0-9A-F]{2}:){31}[0-9A-F]{2})$/.exec(lines[0]!)?.[1];
}

export type Role = "host" | "guest";

/** Both certificates of one connection, as the signer sees them: its own first. */
const statement = (role: Role, share: string, own: string, peer: string) =>
  Buffer.from(JSON.stringify(["gomsoon-team-proof", 1, role, share, own, peer]));

export function prove(identity: DeviceIdentity, role: Role, share: string, own: string, peer: string): string {
  return identity.sign(statement(role, share, own, peer));
}

/**
 * The device whose key signed for exactly this connection, or nothing. The
 * arguments are the signer's: `own` is the certificate the signer uses.
 */
export function proven(
  key: string, proof: string, role: Role, share: string, own: string, peer: string,
): string | undefined {
  try {
    const spki = Buffer.from(key, "base64url");
    const publicKey = createPublicKey({ key: spki, type: "spki", format: "der" });
    if (publicKey.asymmetricKeyType !== "ed25519") return;
    const signed = verify(null, statement(role, share, own, peer), publicKey, Buffer.from(proof, "base64url"));
    return signed ? idOf(publicKey.export({ type: "spki", format: "der" })) : undefined;
  } catch {
    return;
  }
}

/** The system's key store, in the shape of Electron's `safeStorage`. */
export interface Vault {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(bytes: Buffer): string;
}

/**
 * The secret in `file`, made on first use and only ever written sealed by the
 * key store. One that cannot be read is an error, never a new secret.
 */
export async function sealed(file: string, vault: Vault, create: () => string): Promise<string> {
  if (!vault.isEncryptionAvailable()) throw new Error("No key store is available");
  const stored = () => readFile(file).then((bytes) => vault.decryptString(bytes));
  try {
    return await stored();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const secret = create();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    // Made meanwhile by another caller.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return stored();
    throw error;
  }
  try {
    await handle.writeFile(vault.encryptString(secret));
    await handle.sync();
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
  return secret;
}

export async function loadIdentity(file: string, vault: Vault): Promise<DeviceIdentity> {
  const pem = await sealed(file, vault, () =>
    generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Unknown device key");
  return identityOf(key);
}
