import type { ImportedSessionRecord, RemoteSessionCursor, RemoteSessionPage } from "@gomsoon/protocol";

const RETRY_MS = 5_000;

/** Puts changed or further sessions into a list. */
export function mergeRecords(
  known: readonly ImportedSessionRecord[],
  incoming: readonly ImportedSessionRecord[],
): ImportedSessionRecord[] {
  const byId = new Map(known.map((s) => [s.id, s]));
  for (const session of incoming) byId.set(session.id, session);
  return [...byId.values()];
}

/**
 * Reads the rest of a paired Mac's session list, one page at a time and only while nothing more
 * urgent, such as the open chat, is on its way over the same connection.
 */
export class SessionListLoader {
  private next: RemoteSessionCursor | null = null;
  private records: ImportedSessionRecord[] = [];
  /** What the daemon sent on its own meanwhile. A page can be older than that. */
  private changes: ImportedSessionRecord[] = [];
  private allowed = false;
  private reading = false;
  /** Changes when the list starts over, so that an earlier answer is not used. */
  private run = 0;

  constructor(
    private readonly fetchPage: (from: RemoteSessionCursor) => Promise<RemoteSessionPage>,
    /** `list` is every imported session, once the last page has arrived. */
    private readonly onPage: (page: RemoteSessionPage, list: ImportedSessionRecord[] | null) => void,
    private readonly retryMs = RETRY_MS,
  ) {}

  /** `next` is where the first part of the list ended, or null when that was all of it. */
  start(first: ImportedSessionRecord[], next: RemoteSessionCursor | null): void {
    this.run += 1;
    this.next = next;
    this.records = first;
    this.changes = [];
    this.reading = false;
    void this.read();
  }

  restart(): void {
    this.start([], { chats: 0, imported: 0 });
  }

  /**
   * A changed session moves to the front, so no other one is skipped because of it. An archived one
   * moves to the end, and the ones after it move up into the part that was read already.
   */
  changed(records: ImportedSessionRecord[]): void {
    if (!this.next) return;
    if (records.some((s) => s.archivedAt)) this.restart();
    else this.changes = mergeRecords(this.changes, records);
  }

  allow(allowed: boolean): void {
    this.allowed = allowed;
    void this.read();
  }

  private async read(): Promise<void> {
    if (this.reading) return;
    const run = this.run;
    this.reading = true;
    while (this.allowed && this.next) {
      const page = await this.fetchPage(this.next).catch(() => null);
      if (run !== this.run) return;
      if (!page) {
        await new Promise((resolve) => setTimeout(resolve, this.retryMs));
        if (run !== this.run) return;
        continue;
      }
      this.next = page.next;
      this.records = mergeRecords(this.records, page.importedSessions);
      const importedSessions = mergeRecords(page.importedSessions, this.changes);
      this.onPage({ ...page, importedSessions }, page.next ? null : mergeRecords(this.records, this.changes));
    }
    this.reading = false;
  }
}
