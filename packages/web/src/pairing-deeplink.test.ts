import { describe, expect, it } from "vitest";
import { encodePairingUri } from "@gomsoon/protocol";
import { extractPairingOfferUri } from "./pairing-deeplink";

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
