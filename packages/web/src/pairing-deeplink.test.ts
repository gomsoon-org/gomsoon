import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePairingUri } from "@gomsoon/protocol";
import { extractPairingOfferUri, markPairingLinkUsed, subscribePairingDeepLinks } from "./pairing-deeplink";

const native = vi.hoisted(() => ({ launchUrl: undefined as string | undefined, opened: null as null | ((event: { url: string }) => void) }));

vi.mock("@capacitor/app", () => ({
  App: {
    getLaunchUrl: async () => (native.launchUrl ? { url: native.launchUrl } : undefined),
    addListener: async (_name: string, listener: (event: { url: string }) => void) => {
      native.opened = listener;
      return { remove: async () => undefined };
    },
  },
}));

function link(inviteToken: string) {
  return encodePairingUri({
    v: 1,
    relayUrl: "wss://relay.gomsoon.dev/relay",
    routeId: `rt-${"a".repeat(52)}`,
    daemonPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    hostName: "MacBook Pro",
    inviteToken,
    expiresAt: "2026-12-23T12:00:00.000Z",
  });
}

/** Starts the app as Android does, with `launchUrl` as the link it was opened by. */
async function start(launchUrl: string) {
  native.launchUrl = launchUrl;
  native.opened = null;
  const offered = vi.fn();
  const stop = subscribePairingDeepLinks(offered);
  await vi.waitFor(() => expect(native.opened).not.toBeNull());
  return { offered, stop };
}

function stubStorage() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  });
}

describe("subscribePairingDeepLinks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers the link the app was opened by", async () => {
    stubStorage();
    const { offered, stop } = await start(link("inv_fresh_1234567890"));

    expect(offered).toHaveBeenCalledExactlyOnceWith(link("inv_fresh_1234567890"));
    stop();
  });

  // Android hands the same link over again when it restarts the app, for example after an update.
  it("does not offer a link again once it has paired", async () => {
    stubStorage();
    markPairingLinkUsed(link("inv_used_1234567890"));
    const { offered, stop } = await start(link("inv_used_1234567890"));

    native.opened?.({ url: link("inv_used_1234567890") });
    expect(offered).not.toHaveBeenCalled();

    native.opened?.({ url: link("inv_next_1234567890") });
    expect(offered).toHaveBeenCalledExactlyOnceWith(link("inv_next_1234567890"));
    stop();
  });
});

describe("pairing-deeplink", () => {
  it("extracts valid gomsoon://pair and https://#offer= URIs and rejects invalid ones", () => {
    const uri = encodePairingUri({
      v: 1,
      relayUrl: "wss://relay.gomsoon.dev/relay",
      routeId: `rt-${"a".repeat(52)}`,
      daemonPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      hostName: "MacBook Pro",
      inviteToken: "inv_deeplink_test_1234",
      expiresAt: "2026-12-23T12:00:00.000Z",
    });

    expect(extractPairingOfferUri(uri)).toBe(uri);
    const httpsLink = `https://app.gomsoon.dev/${uri.slice(uri.indexOf("#offer="))}`;
    expect(extractPairingOfferUri(httpsLink)).toBe(httpsLink);
    expect(extractPairingOfferUri("gomsoon://pair#offer=invalid")).toBeNull();
    expect(extractPairingOfferUri("https://app.gomsoon.dev/settings")).toBeNull();
    expect(extractPairingOfferUri(null)).toBeNull();
  });
});

it("only offers confirmation for exact marketplace links and ignores duplicate delivery", async () => {
  const offer = vi.fn();
  const plugin = vi.fn();
  native.opened = null;
  native.launchUrl = "gomsoon://plugin/task-bell";
  const stop = subscribePairingDeepLinks(offer, plugin);
  await vi.waitFor(() => expect(plugin).toHaveBeenCalledExactlyOnceWith("task-bell"));
  const send = native.opened as null | ((event: { url: string }) => void);
  for (const url of ["gomsoon://plugin/task-bell", "gomsoon://plugin/../x", "gomsoon://plugin/x?install=1", "https://example.org/#plugin=x"]) send?.({ url });
  expect(plugin).toHaveBeenCalledTimes(1);
  expect(offer).not.toHaveBeenCalled();
  stop();
});
