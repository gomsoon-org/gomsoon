import { useEffect, useState } from "react";
import { maskSecrets } from "@gomsoon/protocol";
import { useSecretReveal } from "./MaskedText";

export function MessageCopy({ text, user }: { text: string; user: boolean }) {
  const [status, setStatus] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  const reveal = useSecretReveal();
  useEffect(() => {
    if (status !== "copied" && status !== "failed") return;
    const timer = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timer);
  }, [status]);

  async function copy() {
    if (status === "pending") return;
    setStatus("pending");
    try {
      const payload = user ? text : reveal ? reveal.maskForCopy(text) : maskSecrets(text);
      await navigator.clipboard.writeText(payload);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  const label = user ? "Copy prompt" : "Copy response";
  const feedback = status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : "";
  return (
    <button
      type="button"
      className={user ? "ws-copy ws-copy-user" : "ws-copy"}
      aria-label={label}
      title={feedback || label}
      onClick={copy}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {status === "copied" ? (
          <path stroke="var(--gm-success)" d="m4 12 5 5L20 6" />
        ) : (
          <>
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </>
        )}
      </svg>
      <span aria-live="polite">{feedback}</span>
    </button>
  );
}
