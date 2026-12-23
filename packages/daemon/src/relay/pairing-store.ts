import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PairedDeviceSchema, type PairedDevice } from "@gomsoon/protocol";
import { isEnoentError, writePrivateJsonAtomic } from "./private-files.js";

const TOKEN_HASH_HEX_RE = /^[a-f0-9]{64}$/;

interface StoredDeviceRecord extends PairedDevice {
  tokenHashHex: string;
}

function parseStoredDevicesFile(raw: unknown): StoredDeviceRecord[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid paired-devices JSON");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["v"] !== 1 || !Array.isArray(obj["devices"])) {
    throw new Error("Invalid paired-devices schema");
  }
  const devices: StoredDeviceRecord[] = [];
  for (const item of obj["devices"]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const tokenHashHex = rec["tokenHashHex"];
    if (typeof tokenHashHex !== "string" || !TOKEN_HASH_HEX_RE.test(tokenHashHex)) continue;
    const pub = PairedDeviceSchema.safeParse(rec);
    if (pub.success) {
      devices.push({ ...pub.data, tokenHashHex });
    }
  }
  return devices;
}

const PAIRED_DEVICES_FILENAME = "paired-devices.json";
const DEFAULT_INVITE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_INVITES = 5;

export interface ActivePairingInvite {
  token: string;
  expiresAt: string;
  expiresAtMs: number;
}

export type RedeemInviteResult =
  | { ok: true; device: PairedDevice; deviceToken: string }
  | { ok: false; code: "invalid_invite" | "expired_invite" };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function toPublicDevice(record: StoredDeviceRecord): PairedDevice {
  return {
    id: record.id,
    name: record.name,
    pairedAt: record.pairedAt,
    lastSeenAt: record.lastSeenAt,
  };
}

export class PairingStore {
  private readonly filePath: string;
  private devices: StoredDeviceRecord[];
  private invites = new Map<string, { tokenHashHex: string; expiresAtMs: number }>();
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(filePath: string, devices: StoredDeviceRecord[]) {
    this.filePath = filePath;
    this.devices = devices;
  }

  static async create(homeDir: string): Promise<PairingStore> {
    const filePath = join(homeDir, PAIRED_DEVICES_FILENAME);
    let devices: StoredDeviceRecord[] = [];
    let raw: string | null = null;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      if (!isEnoentError(err)) {
        throw err;
      }
    }
    if (raw !== null) {
      devices = parseStoredDevicesFile(JSON.parse(raw));
      await chmod(filePath, 0o600);
    }
    return new PairingStore(filePath, devices);
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async persist(): Promise<void> {
    await writePrivateJsonAtomic(this.filePath, {
      v: 1,
      devices: this.devices,
    });
  }

  private pruneExpiredInvites(nowMs = Date.now()): void {
    for (const [key, invite] of this.invites.entries()) {
      if (invite.expiresAtMs <= nowMs) {
        this.invites.delete(key);
      }
    }
  }

  listDevices(): PairedDevice[] {
    return this.devices
      .map(toPublicDevice)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  createInvite(options: { ttlMs?: number; rotate?: boolean } = {}): ActivePairingInvite {
    const nowMs = Date.now();
    this.pruneExpiredInvites(nowMs);
    if (options.rotate) {
      this.invites.clear();
    }
    while (this.invites.size >= MAX_ACTIVE_INVITES) {
      const oldestKey = this.invites.keys().next().value;
      if (oldestKey !== undefined) {
        this.invites.delete(oldestKey);
      } else {
        break;
      }
    }

    const ttlMs = options.ttlMs ?? DEFAULT_INVITE_TTL_MS;
    const token = `inv_${randomBytes(24).toString("base64url")}`;
    const tokenHashHex = sha256Hex(token);
    const expiresAtMs = nowMs + ttlMs;
    this.invites.set(tokenHashHex, { tokenHashHex, expiresAtMs });

    return {
      token,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** When the last unused invite expires, or 0 when there is none. */
  invitesExpireAtMs(): number {
    this.pruneExpiredInvites();
    return Math.max(0, ...[...this.invites.values()].map((invite) => invite.expiresAtMs));
  }

  async redeemInvite(inviteToken: string, deviceName: string): Promise<RedeemInviteResult> {
    return this.enqueueWrite(async () => {
      const nowMs = Date.now();
      const candidateHash = sha256Hex(inviteToken);

      let matchedKey: string | null = null;
      let matchedExpiresAtMs = 0;
      for (const [key, invite] of this.invites.entries()) {
        if (constantTimeHexEqual(invite.tokenHashHex, candidateHash)) {
          matchedKey = key;
          matchedExpiresAtMs = invite.expiresAtMs;
        }
      }

      if (!matchedKey) {
        return { ok: false, code: "invalid_invite" };
      }

      // Always consume on match (single-use)
      this.invites.delete(matchedKey);
      if (matchedExpiresAtMs <= nowMs) {
        return { ok: false, code: "expired_invite" };
      }

      const nowIso = new Date(nowMs).toISOString();
      const deviceToken = `devtok_${randomBytes(32).toString("base64url")}`;
      const record: StoredDeviceRecord = {
        id: `dev_${randomBytes(10).toString("base64url")}`,
        name: deviceName.trim().slice(0, 128) || "Paired Device",
        pairedAt: nowIso,
        lastSeenAt: nowIso,
        tokenHashHex: sha256Hex(deviceToken),
      };
      const previousDevices = this.devices;
      this.devices = [...previousDevices, record];
      try {
        await this.persist();
      } catch (err) {
        this.devices = previousDevices;
        throw err;
      }
      return { ok: true, device: toPublicDevice(record), deviceToken };
    });
  }

  async verifyDeviceToken(deviceToken: string): Promise<PairedDevice | null> {
    const candidateHash = sha256Hex(deviceToken);
    let matched: StoredDeviceRecord | null = null;
    for (const record of this.devices) {
      if (constantTimeHexEqual(record.tokenHashHex, candidateHash)) {
        matched = record;
      }
    }
    if (!matched) return null;

    const matchedId = matched.id;
    return this.enqueueWrite(async () => {
      const current = this.devices.find((d) => d.id === matchedId);
      if (!current) return null;
      current.lastSeenAt = new Date().toISOString();
      await this.persist();
      return toPublicDevice(current);
    });
  }

  hasDevice(deviceId: string): boolean {
    return this.devices.some((d) => d.id === deviceId);
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const previous = this.devices;
      const next = previous.filter((d) => d.id !== deviceId);
      if (next.length === previous.length) return false;
      // The device could have made an invite through a terminal and paired again with it.
      this.invites.clear();
      this.devices = next;
      try {
        await this.persist();
      } catch (err) {
        this.devices = previous;
        throw err;
      }
      return true;
    });
  }

  async revokeAllDevices(): Promise<number> {
    return this.enqueueWrite(async () => {
      const previous = this.devices;
      const previousInvites = new Map(this.invites);
      const count = previous.length;
      this.devices = [];
      this.invites.clear();
      try {
        await this.persist();
      } catch (err) {
        this.devices = previous;
        this.invites.clear();
        for (const [k, v] of previousInvites.entries()) {
          this.invites.set(k, v);
        }
        throw err;
      }
      return count;
    });
  }
}
