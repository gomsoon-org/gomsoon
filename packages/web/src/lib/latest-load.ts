/**
 * Loads a list again on each call and uses only the newest answer, because an earlier one can be
 * older than a change made since. Every call ends when the newest list is in use.
 */
export function latestLoad<T>(read: () => Promise<T>, use: (value: T) => void): () => Promise<void> {
  let run = 0;
  let last = Promise.resolve();
  return () => {
    const own = ++run;
    last = read().then(
      (value) => (own === run ? use(value) : last),
      (error) => {
        if (own === run) throw error;
        return last;
      },
    );
    return last;
  };
}
