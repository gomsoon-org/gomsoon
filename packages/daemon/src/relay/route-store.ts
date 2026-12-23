import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  deriveRelayRouteId,
  generateRelayRouteSecret,
  isPreimageRouteId,
} from "@gomsoon/relay/route-auth";
import { isEnoentError, writePrivateJsonAtomic } from "./private-files.js";

interface StoredRelayRoute {
  v: 1;
  routeSecret: string;
  routeId: string;
}

function parseStoredRelayRoute(raw: unknown): StoredRelayRoute {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid relay route JSON");
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj["v"] !== 1 ||
    typeof obj["routeSecret"] !== "string" ||
    obj["routeSecret"].length === 0 ||
    typeof obj["routeId"] !== "string" ||
    obj["routeId"].length === 0
  ) {
    throw new Error("Invalid relay route fields");
  }
  return {
    v: 1,
    routeSecret: obj["routeSecret"],
    routeId: obj["routeId"],
  };
}

const ROUTE_FILENAME = "relay-route.json";

export interface RelayRouteIdentity {
  routeSecret: string;
  routeId: string;
}

export async function loadOrCreateRelayRoute(homeDir: string): Promise<RelayRouteIdentity> {
  const filePath = join(homeDir, ROUTE_FILENAME);

  let raw: string | null = null;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (!isEnoentError(err)) {
      throw err;
    }
  }

  if (raw !== null) {
    const parsed = parseStoredRelayRoute(JSON.parse(raw));
    const derived = deriveRelayRouteId(parsed.routeSecret);
    if (!isPreimageRouteId(parsed.routeId) || derived !== parsed.routeId) {
      throw new Error("Stored relay routeId does not match routeSecret");
    }
    await chmod(filePath, 0o600);
    return { routeSecret: parsed.routeSecret, routeId: parsed.routeId };
  }

  const routeSecret = generateRelayRouteSecret();
  const routeId = deriveRelayRouteId(routeSecret);
  await writePrivateJsonAtomic(filePath, {
    v: 1,
    routeSecret,
    routeId,
  });
  return { routeSecret, routeId };
}

export async function rotateRelayRoute(homeDir: string): Promise<RelayRouteIdentity> {
  const filePath = join(homeDir, ROUTE_FILENAME);
  const routeSecret = generateRelayRouteSecret();
  const routeId = deriveRelayRouteId(routeSecret);
  await writePrivateJsonAtomic(filePath, {
    v: 1,
    routeSecret,
    routeId,
  });
  return { routeSecret, routeId };
}
