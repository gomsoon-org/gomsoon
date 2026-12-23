import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64Strict } from "./base64.js";

/** Compute a deterministic `sha256:<hex>` fingerprint from a 32-byte base64 X25519 public key. */
export function computePublicKeyFingerprint(publicKeyB64: string): string {
  const bytes = decodeBase64Strict(publicKeyB64);
  if (bytes.byteLength !== 32) {
    throw new Error(`Invalid X25519 public key length: ${bytes.byteLength}`);
  }
  const digest = sha256(bytes);
  let hex = "";
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `sha256:${hex}`;
}

export {
  PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
  PROTECTED_MODE_REQUIRED_CLOSE_CODE,
  PROTECTED_RECORD_FAILED_CLOSE_CODE,
  SecureChannelRejectedError,
  derivePublicKeyFromSecret,
  exportPublicKey,
  exportSecretKey,
  generateKeyPair,
  importPublicKey,
  importSecretKey,
  openClientSecureChannel,
  openDaemonSecureChannel,
  type ClientSecureChannelOptions,
  type DaemonSecureChannelOptions,
  type KeyPair,
  type SecureChannel,
  type SecureChannelEvents,
  type Transport,
  type TransportMessage,
} from "./secure-channel.js";

export {
  CipherState,
  DH_BYTES,
  NOISE_MAX_MESSAGE_BYTES,
  NOISE_NK_PROTOCOL_NAME,
  NOISE_TAG_BYTES,
  NoiseProtocolError,
  createNoiseInitiator,
  createNoiseResponder,
  generateNoiseKeyPair,
  type NoiseHandshake,
  type NoiseKeyPair,
} from "./noise/index.js";

export {
  MAX_CHUNK_DATA_BYTES,
  MAX_FRAME_BYTES,
  chunkCount,
  decodeProtectedRecord,
  encodeProtectedRecord,
  protectedRecordByteLength,
  type DecodedFrame,
  type FrameKind,
} from "./protected-records.js";
