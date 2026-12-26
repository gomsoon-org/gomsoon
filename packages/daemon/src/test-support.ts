/** Helpers for daemon tests that belong to no one folder of the source. */
import { vi } from "vitest";

/**
 * Until the spy is restored, an attempt to signal a process is recorded and
 * refused. Nothing is ever sent.
 */
export function refuseSignals() {
  return vi.spyOn(process, "kill").mockImplementation((pid) => {
    throw new Error(`No process is to be signalled in this test: ${pid}`);
  });
}
