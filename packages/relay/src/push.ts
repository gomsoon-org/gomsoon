/**
 * Hands encrypted notifications to the service that wakes a phone while its app is closed. Nothing
 * is stored here: a message the service does not take is reported back to the Mac that sent it.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";

export interface PushMessage {
  /** The phone's address at the push service. */
  token: string;
  /** Ciphertext only the phone can read, in base64. */
  data: string;
  /**
   * Set when the phone will show nothing for it. The push service holds back all messages to an app
   * that is often woken for nothing, so these do not wake the phone.
   */
  quiet?: true;
}

/**
 * - `unregistered`: the phone's app is gone, or has another token now.
 * - `rejected`: sending the same message again would fail again.
 * - `unavailable`: it may work later.
 */
export type PushResult = "sent" | "unregistered" | "rejected" | "unavailable";

export interface PushSender {
  send(message: PushMessage, signal?: AbortSignal): Promise<PushResult>;
}

/** The push service takes 4096 bytes of data, names included. */
export const MAX_PUSH_DATA_CHARS = 3800;
const MAX_PUSH_BODY_BYTES = 8192;
const TOKEN_PATTERN = /^[A-Za-z0-9_:-]{16,1024}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export class PushRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/** Reads and checks the message in a request. */
export async function readPushMessage(
  req: IncomingMessage,
  timeoutMs: number,
): Promise<PushMessage> {
  const text = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(
      () => reject(new PushRequestError(408, "request_timeout")),
      timeoutMs,
    );
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_PUSH_BODY_BYTES) reject(new PushRequestError(413, "push_too_large"));
      else chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.once("error", reject);
    // Settles the promise, and with it stops the timer, when the sender goes away halfway.
    req.once("close", () => {
      clearTimeout(timer);
      reject(new PushRequestError(400, "invalid_push"));
    });
  });
  try {
    const { token, data, quiet } = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof token === "string" &&
      TOKEN_PATTERN.test(token) &&
      typeof data === "string" &&
      data.length <= MAX_PUSH_DATA_CHARS &&
      BASE64_PATTERN.test(data) &&
      (quiet === undefined || quiet === true)
    ) {
      return { token, data, ...(quiet ? { quiet } : {}) };
    }
  } catch {
    // answered below
  }
  throw new PushRequestError(400, "invalid_push");
}

export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

/** Reads a Google service account key. Returns nothing when there is no such file. */
export function readFcmCredentials(file: string): FcmCredentials | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const key = JSON.parse(text) as Record<string, unknown>;
    const field = (name: string): string => {
      const value = key[name];
      if (typeof value !== "string" || !value) throw new Error(name);
      return value;
    };
    return {
      projectId: field("project_id"),
      clientEmail: field("client_email"),
      privateKey: field("private_key"),
      tokenUri: field("token_uri"),
    };
  } catch {
    // A parser's own message can quote the file, which holds a private key.
    throw new Error("The push credentials file is not valid");
  }
}

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const SIGN_IN_SECONDS = 3600;
/** Signs in again this long before the sign-in ends, so that no message is sent with a stale one. */
const SIGN_IN_MARGIN_MS = 5 * 60_000;

export interface FcmSenderOptions {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** Sends through Firebase Cloud Messaging. */
export function fcmSender(
  credentials: FcmCredentials,
  options: FcmSenderOptions = {},
): PushSender {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credentials.projectId)}/messages:send`;
  let signIn: { access: Promise<string>; endsAt: number } | undefined;

  const requestAccess = async (): Promise<string> => {
    const issuedAt = Math.floor(now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({
      iss: credentials.clientEmail,
      scope: SCOPE,
      aud: credentials.tokenUri,
      iat: issuedAt,
      exp: issuedAt + SIGN_IN_SECONDS,
    })}`;
    const signature = createSign("sha256").update(unsigned).sign(credentials.privateKey, "base64url");
    const res = await request(credentials.tokenUri, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Sign-in failed (${res.status})`);
    const { access_token: access } = (await res.json()) as { access_token?: unknown };
    if (typeof access !== "string") throw new Error("Sign-in gave no token");
    return access;
  };

  const access = (): Promise<string> => {
    if (signIn && now() < signIn.endsAt) return signIn.access;
    const current = {
      access: requestAccess(),
      endsAt: now() + SIGN_IN_SECONDS * 1000 - SIGN_IN_MARGIN_MS,
    };
    signIn = current;
    current.access.catch(() => {
      if (signIn === current) signIn = undefined;
    });
    return current.access;
  };

  const post = async (message: PushMessage, signal?: AbortSignal): Promise<Response> =>
    request(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await access()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token: message.token,
          data: { m: message.data },
          android: { priority: message.quiet ? "NORMAL" : "HIGH" },
        },
      }),
      signal,
    });

  return {
    async send(message, signal) {
      try {
        let res = await post(message, signal);
        if (res.status === 401) {
          signIn = undefined;
          res = await post(message, signal);
        }
        if (res.ok) return "sent";
        const { error } = (await res.json()) as {
          error?: { details?: Array<{ errorCode?: string }> };
        };
        const code = error?.details?.find((detail) => detail.errorCode)?.errorCode;
        if (code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH") return "unregistered";
        return res.status === 400 ? "rejected" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}
