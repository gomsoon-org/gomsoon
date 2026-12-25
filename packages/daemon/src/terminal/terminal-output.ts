/** How far from a cut to look for a place where the text can start. */
const SAFE_START_CHARS = 4_096;

const MODE_CHANGE = /\x1bc|\x1b\[\?([\d;]+)([hl])/g;

/** Applies the mode changes in `text`, such as a switch to the full-screen buffer, to `modes`. */
function applyModes(modes: Map<string, string>, text: string): void {
  for (const [, ids, state] of text.matchAll(MODE_CHANGE)) {
    // A full reset.
    if (!ids) modes.clear();
    else for (const id of ids.split(";")) modes.set(id, state!);
  }
}

/** What a terminal printed, addressed by position since its start. The oldest part is dropped. */
export class TerminalOutput {
  private text = "";
  /** The position of the first character that is still kept. */
  private start = 0;
  private readonly modesAtStart = new Map<string, string>();

  constructor(private readonly keepChars: number) {}

  /** The position after the last character. */
  get end(): number {
    return this.start + this.text.length;
  }

  append(chunk: string): void {
    this.text += chunk;
    // Dropped in large steps, because each one copies all that is kept.
    if (this.text.length > this.keepChars * 2) this.drop(this.tailStart(this.keepChars));
  }

  private drop(to: number): void {
    const gone = to - this.start;
    applyModes(this.modesAtStart, this.text.slice(0, gone));
    this.text = this.text.slice(gone);
    this.start = to;
  }

  /** Up to `max` characters from a position, or null when they are no longer kept. */
  read(from: number, max: number): string | null {
    if (from < this.start) return null;
    const at = from - this.start;
    let length = Math.min(max, this.text.length - at);
    // Both halves of an emoji stay together.
    if (length > 0 && /[\uD800-\uDBFF]/.test(this.text[at + length - 1]!)) {
      length = length > 1 ? length - 1 : 2;
    }
    return this.text.slice(at, at + length);
  }

  /** Where a view of about the last `chars` characters can start, and what has to be written first. */
  tail(chars: number): { start: number; prefix: string } {
    const start = this.tailStart(chars);
    if (start === 0) return { start, prefix: "" };
    const modes = new Map(this.modesAtStart);
    applyModes(modes, this.text.slice(0, start - this.start));
    return { start, prefix: [...modes].map(([id, state]) => `\x1b[?${id}${state}`).join("") };
  }

  private tailStart(chars: number): number {
    const cut = Math.max(0, this.text.length - chars);
    if (cut === 0) return this.start;
    // Half an escape sequence would show up as text.
    const found = this.text.slice(cut, cut + SAFE_START_CHARS).search(/\x1b|(?<=\n)/);
    return this.start + cut + Math.max(0, found);
  }
}
