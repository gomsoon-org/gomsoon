import { describe, expect, it } from "vitest";
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
  isPreimageRouteId,
  isReservedRelayRouteId,
  parseAndVerifyRelayPreimageAuth,
} from "./route-auth.js";

describe("route-auth", () => {
  it("generates self-proving rt-* route IDs and verifies matching Bearer preimage headers", () => {
    const secret = generateRelayRouteSecret();
    const routeId = deriveRelayRouteId(secret);
    expect(isReservedRelayRouteId(routeId)).toBe(true);
    expect(isPreimageRouteId(routeId)).toBe(true);

    const header = formatRelayPreimageAuthHeader(secret);
    expect(parseAndVerifyRelayPreimageAuth(routeId, header)).toEqual({
      ok: true,
      tier: "anonymous",
    });
  });

  it("rejects missing, malformed, or mismatched preimage auth for rt-* routes", () => {
    const secretA = generateRelayRouteSecret();
    const secretB = generateRelayRouteSecret();
    const routeA = deriveRelayRouteId(secretA);

    expect(parseAndVerifyRelayPreimageAuth(routeA, undefined)).toEqual({
      ok: false,
      reason: "missing_auth",
    });
    expect(parseAndVerifyRelayPreimageAuth(routeA, "Bearer wrong")).toEqual({
      ok: false,
      reason: "invalid_auth",
    });
    expect(
      parseAndVerifyRelayPreimageAuth(routeA, formatRelayPreimageAuthHeader(secretB)),
    ).toEqual({
      ok: false,
      reason: "route_denied",
    });
    expect(parseAndVerifyRelayPreimageAuth("rt-short", formatRelayPreimageAuthHeader(secretA))).toEqual({
      ok: false,
      reason: "route_denied",
    });
  });

  it("rejects non-rt legacy route IDs", () => {
    expect(parseAndVerifyRelayPreimageAuth("route_test_123456", undefined)).toEqual({
      ok: false,
      reason: "route_denied",
    });
  });
});
