// Providers can ask in plain prose without a permission event. This is a
// best-effort signal, only for the sidebar. It never grants or blocks a tool.
export function asksForReply(text: string): boolean {
  const lines = text.slice(-8192)
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .split("\n")
    .map(line => line.replace(/[*~]/g, "").trim())
    .filter(line => line && !/^(?:>|https?:|\[.+\]\(.*\)$)/i.test(line));
  const last = lines.at(-1) ?? "";
  if (!last || /^(?:what else can I help|any (?:other |more )?questions)/i.test(last)) return false;

  // A numbered question can precede choices and a recommendation.
  if (lines.slice(-10).some(line => /^[^\p{L}\p{N}]*Q\d+\b.*[?\uFF1F]/iu.test(line))) return true;
  if (/^(?:please |can you |could you )?(?:choose|select|pick|confirm|tell me|reply with|let me know which|provide)\b/i.test(last)) return true;
  return !/^[`#"'“]/.test(last) && /\p{L}/u.test(last) && /[?\uFF1F]$/.test(last);
}
