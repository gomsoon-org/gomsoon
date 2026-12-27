import { useLayoutEffect, useState, type RefObject } from "react";

export function QuestionJump({ scroll }: {
  scroll: RefObject<HTMLDivElement | null>;
}) {
  const [hidden, setHidden] = useState<HTMLElement[]>([]);
  const [above, setAbove] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useLayoutEffect(() => {
    const root = scroll.current;
    if (!root) return;
    // The parent remounts this observer when the set of unanswered questions changes.
    const targets = [...root.querySelectorAll<HTMLElement>("[data-pending-question]")];
    const outside = new Set<HTMLElement>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting) outside.delete(node);
        else outside.add(node);
      }
      const next = targets.filter(node => outside.has(node));
      setAbove(Boolean(next[0] && next[0].getBoundingClientRect().top < root.getBoundingClientRect().top));
      setHidden(next);
    }, { root });
    targets.forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [scroll]);

  if (!hidden.length || dismissed) return null;
  const first = hidden[0]!;
  return (
    <div className="ws-question-jump">
      <button type="button" onClick={() => {
        first.scrollIntoView({ block: "start" });
        first.focus({ preventScroll: true });
      }}>
        <span>{above ? "↑" : "↓"} {hidden.length} unanswered {hidden.length === 1 ? "question" : "questions"}</span>
        <strong>Jump</strong>
      </button>
      <button type="button" aria-label="Dismiss question reminder" onClick={() => setDismissed(true)}>×</button>
    </div>
  );
}
