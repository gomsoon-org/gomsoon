/**
 * Writes a terminal snapshot without letting xterm answer it. Old output can hold queries such as
 * "what kind of terminal are you?"; xterm would answer them again and the answer would be typed
 * into the shell.
 */
export class TerminalReplay {
  private pending = 0;

  get active(): boolean {
    return this.pending > 0;
  }

  write(term: { write(data: string, callback: () => void): void }, data: string): void {
    this.pending += 1;
    term.write(data, () => {
      this.pending -= 1;
    });
  }
}
