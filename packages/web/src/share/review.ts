import type { DraftStorage } from "../lib/prompt-drafts";

/** What Android kept of one share, in the order the phone received it. */
export interface KeptShare {
  id: string;
  text: string;
  files: Omit<SharedPhoto, "share">[];
  /** `reason:name` for each thing that could not be kept. */
  problems: string[];
}

export interface SharedPhoto {
  share: string;
  index: number;
  name: string;
  mimeType: string;
  size: number;
  path: string;
}

export interface ShareProblem {
  reason: string;
  name: string;
}

export interface ShareInbox {
  list(): Promise<KeptShare[]>;
  remove(id: string, index: number): Promise<void>;
  clear(ids: string[]): Promise<void>;
}

export interface ReviewState {
  message: string;
  photos: readonly SharedPhoto[];
  problems: readonly ShareProblem[];
  /** The content is on its way into a draft. */
  busy: boolean;
}

interface Deps {
  inbox: ShareInbox;
  read(path: string): Promise<Blob>;
  storage: DraftStorage | undefined;
}

interface Saved {
  message: string;
  /** Shares whose text is in the message. */
  merged: string[];
  /** Shares that went into a draft or were cancelled, but may still be on the phone. */
  done: string[];
}

const STORAGE_KEY = "gomsoon.shareReview.v1";

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

/** Everything shared from other apps that waits for a chat. Later shares join the ones before them. */
export class ShareReview {
  private saved: Saved;
  private shares: KeptShare[] = [];
  private state: ReviewState | null = null;
  private busy = false;
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: Deps) {
    this.saved = this.load();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): ReviewState | null => this.state;

  /** Takes in what the phone received since the last look. */
  refresh(): Promise<void> {
    return this.inTurn(() => this.reload());
  }

  write(message: string): void {
    if (this.busy || !this.state) return;
    this.saved = { ...this.saved, message };
    this.publish();
  }

  removePhoto(photo: SharedPhoto): Promise<void> {
    return this.inTurn(async () => {
      await this.deps.inbox.remove(photo.share, photo.index);
      await this.reload();
    });
  }

  cancel(): Promise<void> {
    return this.inTurn(() => this.forget());
  }

  /**
   * Reads the photos and passes everything to `put` once. When reading or `put` fails, or another
   * share arrived that the user has not seen, the review stays.
   */
  async handOver(put: (text: string, files: File[]) => void): Promise<void> {
    if (this.busy) return;
    const seen = this.shares.map((share) => share.id).join();
    this.busy = true;
    this.publish();
    try {
      await this.inTurn(async () => {
        if (!this.state) return;
        if (this.shares.map((share) => share.id).join() !== seen) {
          throw new Error("Something else was shared. Check it, then add again.");
        }
        const files: File[] = [];
        for (const photo of this.state.photos) {
          files.push(new File([await this.deps.read(photo.path)], photo.name, { type: photo.mimeType }));
        }
        put(this.state.message.trim(), files);
        await this.forget();
      });
    } finally {
      this.busy = false;
      this.publish();
    }
  }

  private async reload(): Promise<void> {
    const listed = await this.deps.inbox.list();
    const done = listed.filter((share) => this.saved.done.includes(share.id)).map((share) => share.id);
    this.shares = listed.filter((share) => !done.includes(share.id));
    const ids = this.shares.map((share) => share.id);
    const merged = this.saved.merged.filter((id) => ids.includes(id));
    // A message whose shares are all gone belongs to nothing.
    let message = merged.length ? this.saved.message : "";
    for (const share of this.shares) {
      if (merged.includes(share.id)) continue;
      if (share.text) message = message.trim() ? `${message.trimEnd()}\n\n${share.text}` : share.text;
      merged.push(share.id);
    }
    this.saved = { message, merged, done };
    this.publish();
    await this.clearDone();
  }

  /** Marks the shares before deleting them, so a deletion that is cut off cannot bring them back. */
  private async forget(): Promise<void> {
    const ids = this.shares.map((share) => share.id);
    this.shares = [];
    this.saved = { message: "", merged: [], done: [...this.saved.done, ...ids] };
    this.publish();
    await this.clearDone();
  }

  private async clearDone(): Promise<void> {
    if (!this.saved.done.length) return;
    try {
      await this.deps.inbox.clear(this.saved.done);
    } catch {
      // Tried again at the next look.
    }
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.queue.then(work);
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private publish(): void {
    this.state = this.shares.length
      ? {
          message: this.saved.message,
          photos: this.shares.flatMap((share) => share.files.map((file) => ({ ...file, share: share.id }))),
          problems: this.shares.flatMap((share) =>
            share.problems.map((problem) => {
              const colon = problem.indexOf(":");
              return { reason: problem.slice(0, colon), name: problem.slice(colon + 1) };
            }),
          ),
          busy: this.busy,
        }
      : null;
    try {
      const { message, merged, done } = this.saved;
      if (message || merged.length || done.length) {
        this.deps.storage?.setItem(STORAGE_KEY, JSON.stringify(this.saved));
      } else {
        this.deps.storage?.removeItem(STORAGE_KEY);
      }
    } catch {
      // Without storage only the written message is lost when the app closes.
    }
    for (const listener of this.listeners) listener();
  }

  private load(): Saved {
    try {
      const stored = JSON.parse(this.deps.storage?.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
      return {
        message: typeof stored.message === "string" ? stored.message : "",
        merged: strings(stored.merged),
        done: strings(stored.done),
      };
    } catch {
      return { message: "", merged: [], done: [] };
    }
  }
}
