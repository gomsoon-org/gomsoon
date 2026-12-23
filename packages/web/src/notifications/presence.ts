/**
 * Tells the daemon which chat this client has in front of the user, so that nothing is notified
 * about it. That needs a visible, focused window and input within the last few minutes.
 */
const AWAY_MS = 3 * 60_000;

export interface PresenceEnvironment {
  isVisible(): boolean;
  hasFocus(): boolean;
  now(): number;
}

export class Presence {
  private chatId: string | null = null;
  private lastInput: number;
  /** What the daemon last heard; `undefined` when it has heard nothing on this connection. */
  private told: string | null | undefined;

  constructor(
    private readonly env: PresenceEnvironment,
    /** False when it could not be sent. */
    private readonly send: (chatId: string | null) => boolean,
  ) {
    this.lastInput = env.now();
  }

  show(chatId: string | null): void {
    this.chatId = chatId;
    this.update();
  }

  input(): void {
    this.lastInput = this.env.now();
    this.update();
  }

  reconnected(): void {
    this.told = undefined;
    this.update();
  }

  update(): void {
    const looking =
      this.env.isVisible() && this.env.hasFocus() && this.env.now() - this.lastInput < AWAY_MS;
    const next = looking ? this.chatId : null;
    if (next !== this.told && this.send(next)) this.told = next;
  }
}
