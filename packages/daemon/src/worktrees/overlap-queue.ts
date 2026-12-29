/** Runs unrelated work side by side, and work on overlapping places in turn. */
export class OverlapQueue {
  private readonly entries = new Set<{ places: readonly string[]; done: Promise<void> }>();

  constructor(private readonly overlap: (a: string, b: string) => boolean) {}

  run<T>(places: readonly string[], work: () => Promise<T>): Promise<T> {
    const earlier = [...this.entries].filter((entry) =>
      entry.places.some((a) => places.some((b) => this.overlap(a, b))),
    );
    const result = Promise.all(earlier.map((entry) => entry.done)).then(work);
    const entry = { places, done: result.then(() => {}, () => {}) };
    this.entries.add(entry);
    void entry.done.then(() => this.entries.delete(entry));
    return result;
  }
}
