import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect } from "node:http2";
import type { PushSender } from "./push.js";

interface Credentials {
  key: KeyObject;
  keyId: string;
  teamId: string;
}

export function readAppleCredentials(file: string): Credentials | undefined {
  try {
    const { keyId, teamId, privateKey } = JSON.parse(readFileSync(file, "utf8"));
    const key = createPrivateKey(privateKey);
    if (!/^[A-Z0-9]{10}$/.test(keyId) || !/^[A-Z0-9]{10}$/.test(teamId) ||
        key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error();
    return { keyId, teamId, key };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Invalid Apple push credentials");
  }
}

type Post = (origin: string, headers: Record<string, string>, body: string,
             signal?: AbortSignal) => Promise<number>;

const post: Post = (origin, headers, body, signal) => new Promise((resolve, reject) => {
  const session = connect(origin);
  const finish = (status: number) => {
    session.destroy();
    resolve(status);
  };
  session.on("error", () => finish(503));
  try {
    const stream = session.request(headers, { signal });
    stream.on("error", () => finish(503));
    stream.on("close", () => finish(503));
    stream.on("response", (response) => finish(response[":status"] ?? 503));
    stream.end(body);
  } catch (error) {
    session.destroy();
    reject(error);
  }
});

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function appleSender({ key, keyId, teamId }: Credentials, send: Post = post): PushSender {
  let issued = 0;
  let jwt = "";
  return {
    async send({ token, data, quiet }, signal) {
      const match = /^apns(-dev)?:((?:[a-f0-9]{2}){8,500})$/.exec(token);
      if (!match) return "rejected";
      const now = Math.floor(Date.now() / 1000);
      if (!jwt || now - issued >= 3000) {
        const input = encode({ alg: "ES256", kid: keyId }) + "." + encode({ iss: teamId, iat: now });
        const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
        jwt = input + "." + signature.toString("base64url");
        issued = now;
      }
      const aps = quiet ? { "content-available": 1 } : {
        alert: { title: "Review needed", body: "Tap to open Gomsoon." }, sound: "default",
      };
      try {
        const status = await send(match[1] ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com", {
          ":method": "POST",
          ":path": "/3/device/" + match[2],
          authorization: "bearer " + jwt,
          "apns-topic": "com.gomsoon.app",
          "apns-push-type": quiet ? "background" : "alert",
          "apns-priority": quiet ? "5" : "10",
          "apns-expiration": "0",
        }, JSON.stringify({ aps, m: data }), signal);
        if (status === 200) return "sent";
        if (status === 410) return "unregistered";
        return status === 400 || status === 413 ? "rejected" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}

export function phoneSender(android?: PushSender, apple?: PushSender): PushSender | undefined {
  if (!android && !apple) return undefined;
  return {
    async send(message, signal) {
      const sender = /^apns(-dev)?:/.test(message.token) ? apple : android;
      return sender ? sender.send(message, signal) : "unavailable";
    },
  };
}
