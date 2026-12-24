import { z } from "zod";

/** The list the apps read to learn about new versions. It needs no account. */
export const RELEASES_URL = "https://api.github.com/repos/gomsoon-org/gomsoon/releases?per_page=50";

export type UpdatePlatform = "mac" | "android";

export interface AvailableUpdate {
  version: string;
  tag: string;
}

const PublishedReleaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(z.object({ name: z.string() })),
});

const TAG_PATTERNS: Record<UpdatePlatform, RegExp> = {
  mac: /^(?:desktop-)?v(\d+\.\d+\.\d+)$/,
  android: /^(?:android-)?v(\d+\.\d+\.\d+)$/,
};

const REQUIRED_ASSETS: Record<UpdatePlatform, (version: string) => string[]> = {
  mac: () => ["latest-mac.yml"],
  android: (version) => [`Gomsoon-${version}-android.apk`, "SHA256SUMS-android.txt"],
};

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let part = 0; part < 3; part += 1) {
    const difference = (left[part] ?? 0) - (right[part] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The newest published release above `currentVersion` that this platform can install. */
export function findUpdate(
  releases: unknown,
  platform: UpdatePlatform,
  currentVersion: string,
): AvailableUpdate | null {
  const installed = /^(\d+\.\d+\.\d+)([.-].+)?$/.exec(currentVersion);
  if (!Array.isArray(releases) || !installed) return null;
  const [, base = "", suffix] = installed;
  let best: AvailableUpdate | null = null;
  for (const entry of releases) {
    const parsed = PublishedReleaseSchema.safeParse(entry);
    if (!parsed.success || parsed.data.draft || parsed.data.prerelease) continue;
    const { tag_name: tag, assets } = parsed.data;
    const version = TAG_PATTERNS[platform].exec(tag)?.[1];
    if (!version) continue;
    // A prerelease of a version comes before that version itself.
    const newer = best
      ? compareVersions(version, best.version) > 0
      : compareVersions(version, base) > 0 || (suffix !== undefined && version === base);
    if (!newer) continue;
    const names = new Set(assets.map((asset) => asset.name));
    if (REQUIRED_ASSETS[platform](version).every((name) => names.has(name))) {
      best = { version, tag };
    }
  }
  return best;
}
