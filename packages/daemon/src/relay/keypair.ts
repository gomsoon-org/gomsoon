import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  computePublicKeyFingerprint,
  derivePublicKeyFromSecret,
  exportPublicKey,
  exportSecretKey,
  generateKeyPair,
  importPublicKey,
  importSecretKey,
  type KeyPair,
} from "@gomsoon/relay/e2ee";
import { isEnoentError, writePrivateJsonAtomic } from "./private-files.js";

interface StoredKeyPair {
  v: 1;
  publicKeyB64: string;
  secretKeyB64: string;
}

function parseStoredKeyPair(raw: unknown): StoredKeyPair {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid keypair JSON");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj["v"] !== 1 ||
    typeof obj["publicKeyB64"] !== "string" ||
    obj["publicKeyB64"].length === 0 ||
    typeof obj["secretKeyB64"] !== "string" ||
    obj["secretKeyB64"].length === 0
  ) {
    throw new Error("Invalid keypair fields");
  }
  return {
    v: 1,
    publicKeyB64: obj["publicKeyB64"],
    secretKeyB64: obj["secretKeyB64"],
  };
}

const KEYPAIR_FILENAME = "daemon-keypair.json";

export interface DaemonKeyPairBundle {
  keyPair: KeyPair;
  publicKeyB64: string;
  keyFingerprint: string;
}

export function daemonKeyFingerprint(publicKeyB64: string): string {
  return computePublicKeyFingerprint(publicKeyB64);
}

export async function loadOrCreateDaemonKeyPair(homeDir: string): Promise<DaemonKeyPairBundle> {
  const filePath = join(homeDir, KEYPAIR_FILENAME);

  let raw: string | null = null;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (!isEnoentError(err)) {
      throw err;
    }
  }

  if (raw !== null) {
    const parsed = parseStoredKeyPair(JSON.parse(raw));
    const secretKey = importSecretKey(parsed.secretKeyB64);
    const publicKey = importPublicKey(parsed.publicKeyB64);
    const derivedPublic = derivePublicKeyFromSecret(secretKey);
    const publicKeyB64 = exportPublicKey(publicKey);
    if (exportPublicKey(derivedPublic) !== publicKeyB64) {
      throw new Error("Stored public key does not match secret key");
    }
    await chmod(filePath, 0o600);
    return {
      keyPair: { publicKey, secretKey },
      publicKeyB64,
      keyFingerprint: daemonKeyFingerprint(publicKeyB64),
    };
  }

  const keyPair = generateKeyPair();
  const publicKeyB64 = exportPublicKey(keyPair.publicKey);
  const secretKeyB64 = exportSecretKey(keyPair.secretKey);
  await writePrivateJsonAtomic(filePath, {
    v: 1,
    publicKeyB64,
    secretKeyB64,
  });

  return {
    keyPair,
    publicKeyB64,
    keyFingerprint: daemonKeyFingerprint(publicKeyB64),
  };
}
