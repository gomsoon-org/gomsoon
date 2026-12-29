import { isWithin } from "./removing.js";

/** Runs work on unrelated folders side by side, and in turn when one folder holds the other. */
export class FolderQueue {
  private readonly entries = new Set<{ folders: readonly string[]; done: Promise<void> }>();

  run<T>(folders: readonly string[], work: () => Promise<T>): Promise<T> {
    const earlier = [...this.entries].filter((entry) =>
      entry.folders.some((a) => folders.some((b) => isWithin(a, b) || isWithin(b, a))),
    );
    const result = Promise.all(earlier.map((entry) => entry.done)).then(work);
    const entry = { folders, done: result.then(() => {}, () => {}) };
    this.entries.add(entry);
    void entry.done.then(() => this.entries.delete(entry));
    return result;
  }
}
