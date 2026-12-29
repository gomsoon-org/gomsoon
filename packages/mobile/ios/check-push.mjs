// Run after pnpm build on macOS. Only a loopback relay and a temporary signing key are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Phones } from "../../daemon/dist/notifications/phones.js";
import { startRelay } from "../../relay/dist/index.js";
import { appleSender, phoneSender } from "../../relay/dist/apple.js";

const homeDir = mkdtempSync(join(tmpdir(), "push-check-"));
const key = randomBytes(32).toString("base64");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
let payload;
const apple = appleSender({ key: privateKey, keyId: "test", teamId: "test" },
  async (_, headers, body) => {
    assert.equal(headers["apns-topic"], "com.gomsoon.app");
    assert.doesNotMatch(body, /private-|chatId|requestId/);
    payload = JSON.parse(body);
    return 200;
  });
const relay = await startRelay({ host: "127.0.0.1", port: 0, pushSender: phoneSender(undefined, apple) });
const phones = await Phones.create({
  homeDir, url: `http://127.0.0.1:${relay.port}/push`, isPaired: id => id === "fixture",
  retryDelaysMs: [],
});
try {
  await phones.register("fixture", { key, token: "apns-dev:" + "ab".repeat(32) });
  assert.equal((await phones.send({
    id: "notice", kind: "permission", requestId: "private-request", title: "private-project",
    body: "private-command", target: { type: "chat", chatId: "private-chat" },
  })).sent, true);
  assert.equal(payload.aps.alert.title, "Review needed");
  const main = join(homeDir, "main.swift");
  writeFileSync(main, `
import Foundation
func profile(_ environment: String) -> Data {
    let plist = try! PropertyListSerialization.data(fromPropertyList:
        ["Entitlements": ["aps-environment": environment]], format: .xml, options: 0)
    return Data([0, 255]) + plist + Data([255, 0])
}
precondition(PushEnvelope.tokenPrefix(profile: profile("development")) == "apns-dev:")
precondition(PushEnvelope.tokenPrefix(profile: profile("production")) == "apns:")
precondition(PushEnvelope.tokenPrefix(profile: nil) == "apns:")
precondition(PushEnvelope.tokenPrefix(profile: Data()) == nil)
let key = Data(base64Encoded: readLine()!)!
let message = readLine()!
let alert = PushEnvelope.open(message, key: key)!
precondition(alert.id == "notice")
precondition(alert.matches(chatId: "private-chat"))
precondition(!alert.matches(chatId: "other"))
precondition(!alert.matches(chatId: nil))
precondition(PushEnvelope.open(message, key: key)?.target?.chatId == "private-chat")
precondition(PushEnvelope.open(message, key: Data(count: 32)) == nil)
var bytes = Data(base64Encoded: message)!
bytes[20] ^= 1
precondition(PushEnvelope.open(bytes.base64EncodedString(), key: key) == nil)
`);
  const executable = join(homeDir, "check");
  execFileSync("swiftc", [join(import.meta.dirname, "App/App/PushEnvelope.swift"), main, "-o", executable]);
  execFileSync(executable, { input: key + "\n" + payload.m + "\n" });
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(payload), { flag: "wx" });
  console.log("Mac -> loopback relay -> mock APNs -> CryptoKit passed, including wrong key and tamper checks");
} finally {
  await phones.close();
  await relay.close();
  rmSync(homeDir, { recursive: true, force: true });
}
