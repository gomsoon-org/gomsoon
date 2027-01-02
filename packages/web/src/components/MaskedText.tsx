import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { defaultSecretPlaceholder, maskSecrets, segmentSecrets, type SecretMatch } from "@gomsoon/protocol";

interface SecretRevealState {
  isRevealed(id: string): boolean;
  toggle(id: string, value: string): void;
  /** Masks text for clipboard copy: hidden secrets stay redacted, revealed ones keep raw values. */
  maskForCopy(text: string, idPrefix?: string): string;
}

const SecretRevealContext = createContext<SecretRevealState | null>(null);

export function SecretRevealProvider({ children }: { children: ReactNode }) {
  // Maps revealed segment id -> raw secret value. Kept pure in one state for React StrictMode.
  const [revealed, setRevealed] = useState<ReadonlyMap<string, string>>(() => new Map());

  const toggle = useCallback((id: string, value: string) => {
    setRevealed((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, value);
      return next;
    });
  }, []);

  const state = useMemo<SecretRevealState>(() => {
    const revealedIds = new Set(revealed.keys());
    const revealedValues = new Set(revealed.values());
    return {
      isRevealed: (id) => revealed.has(id),
      toggle,
      maskForCopy: (text, idPrefix) => {
        if (idPrefix) {
          return maskSecrets(text, { idPrefix, revealedIds });
        }
        const segments = segmentSecrets(text, "copy");
        if (segments.length === 1 && segments[0]!.kind === "text") return text;
        let out = "";
        for (const seg of segments) {
          if (seg.kind === "text") {
            out += seg.text;
          } else if (revealedValues.has(seg.match.value)) {
            out += seg.match.value;
          } else {
            out += defaultSecretPlaceholder(seg.match);
          }
        }
        return out;
      },
    };
  }, [revealed, toggle]);

  return <SecretRevealContext.Provider value={state}>{children}</SecretRevealContext.Provider>;
}

export function useSecretReveal(): SecretRevealState | null {
  return useContext(SecretRevealContext);
}

function SecretToken({
  id,
  match,
  revealed,
  onToggle,
}: {
  id: string;
  match: SecretMatch;
  revealed: boolean;
  onToggle: (id: string, value: string) => void;
}) {
  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    onToggle(id, match.value);
  };

  if (revealed) {
    return (
      <span className="ws-secret-revealed gm-mono" data-secret-revealed="true">
        <span className="ws-secret-value">{match.value}</span>
        <button
          type="button"
          className="ws-secret-action"
          aria-label="Hide secret"
          onClick={handleClick}
        >
          [Hide]
        </button>
      </span>
    );
  }

  const hiddenLabel =
    match.kind === "private_key"
      ? `Private key hidden (${match.lineCount} lines)`
      : "••••••••••••";

  return (
    <span className="ws-secret-mask gm-mono" data-secret-masked="true">
      <span className="ws-secret-dots">{hiddenLabel}</span>
      <button
        type="button"
        className="ws-secret-action"
        aria-label={match.kind === "private_key" ? "Reveal private key" : "Reveal secret"}
        onClick={handleClick}
      >
        Reveal
      </button>
    </span>
  );
}

export function MaskedText({ text, idPrefix = "s" }: { text: string; idPrefix?: string }) {
  const shared = useSecretReveal();
  const [localRevealed, setLocalRevealed] = useState<ReadonlySet<string>>(() => new Set());

  const segments = useMemo(() => segmentSecrets(text, idPrefix), [text, idPrefix]);
  if (segments.length === 0) return null;
  if (segments.length === 1 && segments[0]!.kind === "text") {
    return <>{text}</>;
  }

  const isRevealed = (id: string) => (shared ? shared.isRevealed(id) : localRevealed.has(id));
  const toggle = (id: string, value: string) => {
    if (shared) {
      shared.toggle(id, value);
      return;
    }
    setLocalRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <>
      {segments.map((seg, idx) =>
        seg.kind === "text" ? (
          <span key={idx}>{seg.text}</span>
        ) : (
          <SecretToken
            key={seg.id}
            id={seg.id}
            match={seg.match}
            revealed={isRevealed(seg.id)}
            onToggle={toggle}
          />
        ),
      )}
    </>
  );
}
