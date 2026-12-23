const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const BASE64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i;
}

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.byteLength; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      BASE64_ALPHABET[(n >>> 18) & 0x3f]! +
      BASE64_ALPHABET[(n >>> 12) & 0x3f]! +
      BASE64_ALPHABET[(n >>> 6) & 0x3f]! +
      BASE64_ALPHABET[n & 0x3f]!;
  }
  const rem = bytes.byteLength - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += BASE64_ALPHABET[(n >>> 18) & 0x3f]! + BASE64_ALPHABET[(n >>> 12) & 0x3f]! + "==";
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      BASE64_ALPHABET[(n >>> 18) & 0x3f]! +
      BASE64_ALPHABET[(n >>> 12) & 0x3f]! +
      BASE64_ALPHABET[(n >>> 6) & 0x3f]! +
      "=";
  }
  return out;
}

export function decodeBase64Strict(input: string): Uint8Array {
  if (typeof input !== "string" || input.length % 4 !== 0 || !STRICT_BASE64_RE.test(input)) {
    throw new Error("Invalid base64 encoding");
  }
  if (input.length === 0) return new Uint8Array(0);
  const pad = input.endsWith("==") ? 2 : input.endsWith("=") ? 1 : 0;
  const outLen = (input.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < input.length; i += 4) {
    const c0 = BASE64_LOOKUP[input.charCodeAt(i)]!;
    const c1 = BASE64_LOOKUP[input.charCodeAt(i + 1)]!;
    const c2 = input[i + 2] === "=" ? 0 : BASE64_LOOKUP[input.charCodeAt(i + 2)]!;
    const c3 = input[i + 3] === "=" ? 0 : BASE64_LOOKUP[input.charCodeAt(i + 3)]!;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (n >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (n >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = n & 0xff;
  }
  if (encodeBase64(out) !== input) {
    throw new Error("Non-canonical base64 encoding");
  }
  return out;
}

export function encodeBase64UrlNoPad(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeBase64UrlStrict(input: string): Uint8Array {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]*$/.test(input)) {
    throw new Error("Invalid base64url encoding");
  }
  const mod = input.length % 4;
  if (mod === 1) throw new Error("Invalid base64url length");
  const standard = input.replace(/-/g, "+").replace(/_/g, "/") + (mod === 0 ? "" : "=".repeat(4 - mod));
  const bytes = decodeBase64Strict(standard);
  if (encodeBase64UrlNoPad(bytes) !== input) {
    throw new Error("Non-canonical base64url encoding");
  }
  return bytes;
}
