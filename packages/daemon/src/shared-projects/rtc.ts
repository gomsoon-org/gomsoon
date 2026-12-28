import { randomBytes } from "node:crypto";
import { RTCPeerConnection, type PeerConfig } from "werift";
import { servePeer } from "./transport.js";

/** Only the daemon loads WebRTC. Tests can bind both peers to loopback. */
export function createPeerEngine(addresses?: PeerConfig["iceInterfaceAddresses"]) {
  return servePeer((stun) => {
    if (!stun.every((url) => /^stun:[A-Za-z0-9.[\]:-]+$/.test(url))) throw new Error("Expected STUN URLs");
    return new RTCPeerConnection({
      compatibility: "standard",
      iceServers: stun.map((urls) => ({ urls })),
      iceUseDefaultStunServer: false,
      iceFilterCandidatePair: (pair) => pair.localCandidate.type !== "relay" && pair.remoteCandidate.type !== "relay",
      // The signaling server accepts exactly 24 base64 characters. A prefix
      // longer than werift's generated password replaces the whole password.
      icePasswordPrefix: randomBytes(18).toString("base64"),
      iceInterfaceAddresses: addresses,
      iceAdditionalHostAddresses: addresses && Object.values(addresses),
      iceUseIpv6: !addresses || !!addresses.udp6,
      iceUseIpv4: !addresses || !!addresses.udp4,
    });
  });
}
