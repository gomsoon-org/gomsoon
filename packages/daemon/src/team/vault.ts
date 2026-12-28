import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from "node:crypto";
import type { Vault } from "./invite.js";

const NONCE = 12;
const TAG = 16;

/** Files in team-keys/v2 contain a fresh nonce, the ciphertext and its authentication tag. */
export function teamVault(key: Buffer): Vault {
  if (key.length !== 32) throw new Error("Invalid team key");
  const secret = createSecretKey(key);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const nonce = randomBytes(NONCE);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce, { authTagLength: TAG });
      return Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString(bytes) {
      if (bytes.length < NONCE + TAG) throw new Error("Invalid team record");
      const decipher = createDecipheriv("aes-256-gcm", secret, bytes.subarray(0, NONCE), { authTagLength: TAG });
      decipher.setAuthTag(bytes.subarray(-TAG));
      return Buffer.concat([decipher.update(bytes.subarray(NONCE, -TAG)), decipher.final()]).toString("utf8");
    },
  };
}
