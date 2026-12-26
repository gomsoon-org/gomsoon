import { setupClipped } from "./setup-view";
import { useId, useLayoutEffect, useRef, useState } from "react";

/**
 * Characters that could hide part of a command or change the order it is read in,
 * and ones that look like a space or nothing without being an ordinary space.
 */
const UNSEEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u034f\u115f\u1160\u2800\u3164\uffa0\p{Cf}]|(?! )\p{Zs}/gu;

/** A run of blanks long enough to push what follows it out of sight. */
const BLANK_RUN = /[ \t]{8,}/g;

export function readable(command: string): string {
  return command
    .replace(UNSEEN, (character) => {
      const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      return `[U+${code}]`;
    })
    .replace(BLANK_RUN, (run, at: number, text: string) => {
      // Indentation at the start of a line is ordinary.
      if ((at === 0 || text[at - 1] === "\n") && run.length < 40) return run;
      return `[${run.length} ${run.includes("\t") ? "spaces or tabs" : "spaces"}]`;
    });
}

export interface SetupCardViewProps {
  commands: string[];
  busy: boolean;
  /** True while part of the commands is outside what the card shows. */
  clipped: boolean;
  error: string | null;
  onDecide: (run: boolean) => void;
  cardRef?: React.Ref<HTMLElement>;
  commandsRef?: React.Ref<HTMLPreElement>;
}

export function SetupCardView({
  commands,
  busy,
  clipped,
  error,
  onDecide,
  cardRef,
  commandsRef,
}: SetupCardViewProps) {
  const titleId = useId();

  return (
    <section className="gm-setup-card" aria-labelledby={titleId} ref={cardRef}>
      <h2 id={titleId}>This repository wants to run setup commands here</h2>
      {clipped ? (
        <p className="gm-setup-more">Not everything fits. Scroll to read all of it before you run it.</p>
      ) : null}
      <pre className="gm-mono" tabIndex={0} aria-label="Setup commands" ref={commandsRef}>
        {readable(commands.join("\n"))}
      </pre>
      <p>From gomsoon.json. Once you run them, you are not asked again until they change.</p>
      {error ? (
        <p className="gm-setup-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="gm-setup-actions">
        <button type="button" className="ws-btn" disabled={busy} onClick={() => onDecide(false)}>
          Skip
        </button>
        <button type="button" className="ws-btn active" disabled={busy} onClick={() => onDecide(true)}>
          Run commands
        </button>
      </div>
    </section>
  );
}

export interface SetupCardProps {
  startError?: string;
  commands: string[];
  /** Answers the request. Resolves once the daemon has taken the answer. */
  onDecide: (run: boolean) => Promise<void>;
}

export function SetupCard({ commands, onDecide, startError }: SetupCardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clipped, setClipped] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const commandsRef = useRef<HTMLPreElement>(null);

  // Measured rather than counted: wrapping and the screen decide what is in view.
  useLayoutEffect(() => {
    const boxes = [cardRef.current, commandsRef.current].filter((box) => box !== null);
    const measure = () =>
      setClipped(boxes.some(setupClipped));
    measure();
    const observer = new ResizeObserver(measure);
    for (const box of boxes) observer.observe(box);
    return () => observer.disconnect();
  }, [commands]);

  const decide = (run: boolean) => {
    setBusy(true);
    setError(null);
    onDecide(run).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
    });
  };

  return (
    <SetupCardView
      commands={commands}
      busy={busy}
      clipped={clipped}
      error={error ?? startError ?? null}
      onDecide={decide}
      cardRef={cardRef}
      commandsRef={commandsRef}
    />
  );
}
