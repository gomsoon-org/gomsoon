/** Whether a plugin's declared Gomsoon version range fits this Mac. */
import semver from "semver";

export type RequirementCheck = { ok: true } | { ok: false; reason: string };

export function checkRequirement(range: string, appVersion: string): RequirementCheck {
  // An empty range means "any version" to semver; a manifest has to say which.
  if (!range.trim() || semver.validRange(range) === null) {
    return { ok: false, reason: `The required Gomsoon version "${range}" is not a version range.` };
  }
  if (semver.satisfies(appVersion, range, { includePrerelease: true })) return { ok: true };
  const minimum = /^\s*>=\s*(\d+\.\d+\.\d+[^\s|]*)\s*$/.exec(range)?.[1];
  const needs = minimum ? `${minimum} or newer` : range;
  return { ok: false, reason: `Needs Gomsoon ${needs}. This Mac runs ${appVersion}.` };
}
