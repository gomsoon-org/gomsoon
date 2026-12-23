import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodePairingUri } from "@gomsoon/protocol";
import { exportPublicKey, generateKeyPair } from "@gomsoon/relay/e2ee";
import { afterEach, expect, it, vi } from "vitest";

let dir: string | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

// Source-level tests cannot see code the bundler removes, so this one runs the production bundle.
it("handles relay frames in the production bundle", async () => {
  const { build } = await import("vite");
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL("./remote-client.ts", import.meta.url)),
        formats: ["es"],
      },
    },
  });
  const output = (Array.isArray(result) ? result[0]! : result) as {
    output: Array<{ type: string; code?: string }>;
  };
  dir = await mkdtemp(join(tmpdir(), "gomsoon-web-bundle-"));
  const file = join(dir, "remote-client.mjs");
  await writeFile(file, output.output.find((chunk) => chunk.type === "chunk")!.code!);

  class FakeRelaySocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(): void {
      queueMicrotask(() =>
        this.dispatchEvent(new MessageEvent("message", { data: '{"type":"not_ready"}' })),
      );
    }
    close(): void {
      this.readyState = 3;
    }
  }
  vi.stubGlobal("WebSocket", FakeRelaySocket);
  const { RemoteRelayClient } = (await import(
    /* @vite-ignore */ pathToFileURL(file).href
  )) as typeof import("./remote-client");
  const uri = encodePairingUri({
    v: 1,
    relayUrl: "wss://relay.gomsoon.dev/relay",
    routeId: `rt-${"a".repeat(52)}`,
    daemonPublicKey: exportPublicKey(generateKeyPair().publicKey),
    hostName: "Mac",
    inviteToken: "inv_bundle_12345678",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });

  await expect(
    Promise.race([
      new RemoteRelayClient({ storage: null }).pairWithOfferUri(uri),
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("relay frame was ignored")), 2_000),
      ),
    ]),
  ).rejects.toThrow("Invalid e2ee_ready envelope");
}, 20_000);
