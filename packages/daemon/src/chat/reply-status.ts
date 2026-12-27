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
  const choices = new Set<string>();
  let inQuestion = false;
  for (const line of lines.slice(-10)) {
    if (/^[^\p{L}\p{N}]*Q\d+\b/iu.test(line)) {
      if (/[?？]/.test(line)) return true;
      inQuestion = true;
      choices.clear();
    } else if (/^#/.test(line)) {
      inQuestion = false;
    } else if (inQuestion) {
      // A heading like "Q8. Color" can introduce "G — Gray" and "H — Blue".
      const label = /^(?:[-+•]\s+)?([A-Z]|\d+)\s*[.—–:)-]\s*\S/u.exec(line)?.[1];
      if (label) choices.add(label);
      if (choices.size >= 2) return true;
    }
  }
  // Korean requests to pick or select, including polite endings.
  if (/(?:\uACE8\uB77C|\uC120\uD0DD\uD574)\s*(?:\uC918\uC694?|\uC8FC\uC138\uC694)[.!。！]*$/u.test(last)) return true;
  if (/^(?:please |can you |could you )?(?:choose|select|pick|confirm|tell me|reply with|let me know which|provide)\b/i.test(last)) return true;
  return !/^[`#"'“]/.test(last) && /\p{L}/u.test(last) && /[?\uFF1F]$/.test(last);
}
