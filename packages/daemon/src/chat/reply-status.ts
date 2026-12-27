// Providers can ask in plain prose without a permission event. This is a
// best-effort signal, only for the sidebar. It never grants or blocks a tool.
const ENGLISH_CLOSER = /^(?:what else can I help|any (?:other |more )?questions|let me know if you (?:need|want|have) anything else)/i;
const KOREAN_CLOSER = /(?:(?:\uB354|\uB2E4\uB978|\uCD94\uAC00\uB85C?)\s*(?:\uAD81\uAE08\uD55C|\uD544\uC694\uD55C|\uC6D0\uD558\uC2DC\uB294)|\uAD81\uAE08\uD55C\s*(?:\uC810|\uAC83|\uAC8C))[^\n]*(?:\uC788\uC73C\uC2DC\uBA74|\uC788\uC73C\uBA74|\uC788\uC73C\uC2E0\uAC00\uC694|\uC788\uB098\uC694)|(?:\uB354|\uCD94\uAC00\uB85C?)\s*\uD544\uC694\uD558\uC2DC\uBA74/u;
const KOREAN_REPLY_REQUEST = /(?:(?:\uACE8\uB77C|\uC120\uD0DD\uD574|\uC54C\uB824|\uB2F5\uD574|\uB2F5\uBCC0\uD574|\uB9D0\uD574|\uB9D0\uC500\uD574|\uC815\uD574|\uACB0\uC815\uD574|\uD655\uC778\uD574)\s*(?:\uC918\uC694?|\uC8FC\uC138\uC694|\uC8FC\uC2ED\uC2DC\uC624|\uC8FC\uC2DC\uACA0\uC5B4\uC694\??)|(?:\uD655\uC778|\uB2F5\uBCC0|\uC120\uD0DD|\uACB0\uC815)\s*\uBD80\uD0C1(?:\uB4DC\uB824\uC694|\uB4DC\uB9BD\uB2C8\uB2E4|\uD574\uC694|\uD569\uB2C8\uB2E4))[.!。！]*$/u;
const ANSWER_SHEET_PATH = /\/tmp\/(?:grilling|interview-me)\/[^\s]+\.html\b/i;

export function asksForReply(text: string): boolean {
  const rawLines = text.slice(-8192)
    .replace(/```[\s\S]*?(?:```|$)/g, "")
    .split("\n")
    .map(line => line.replace(/[*~]/g, "").trim())
    .filter(line => line && !/^(?:https?:|\[.+\]\(.*\)$)/i.test(line));
  const lines = rawLines.filter(line => !line.startsWith(">"));
  const last = lines.at(-1) ?? "";
  const lastBody = last.replace(/[\s)\]」』]+$/u, "");
  if (lastBody && (ENGLISH_CLOSER.test(lastBody) || KOREAN_CLOSER.test(lastBody))) return false;

  // Structured questions (Q1, Q:, grilling/interview-me rounds) can appear
  // inside blockquotes or precede choices, GUESS:, and recommendations.
  const structuredWindow = rawLines
    .slice(-25)
    .map(line => line.replace(/^(?:>\s*)+/, "").replace(/[*~]/g, "").trim())
    .filter(Boolean);
  const hasAnswerSheet = structuredWindow.some(line => ANSWER_SHEET_PATH.test(line));
  const choices = new Set<string>();
  let inQuestion = false;
  let pendingUnnumberedQ = false;
  let hasFaqAnswer = false;
  for (const line of structuredWindow) {
    if (/^[^\p{L}\p{N}]*Q\d+\b/iu.test(line)) {
      if (/[?？]/.test(line) || hasAnswerSheet) return true;
      inQuestion = true;
      pendingUnnumberedQ = false;
      choices.clear();
    } else if (/^[^\p{L}\p{N}]*Q\s*:/iu.test(line)) {
      inQuestion = true;
      pendingUnnumberedQ = /[?？]/.test(line);
      hasFaqAnswer = false;
      choices.clear();
      if (hasAnswerSheet) return true;
    } else if (/^#/.test(line)) {
      if (pendingUnnumberedQ && !hasFaqAnswer) return true;
      inQuestion = false;
      pendingUnnumberedQ = false;
    } else if (inQuestion) {
      if (/^(?:GUESS|\uCD94\uCE21)\s*:/iu.test(line)) return true;
      if (/^A\s*:/i.test(line) && choices.size === 0) hasFaqAnswer = true;
      // A heading like "Q8. Color" can introduce "G — Gray" and "H — Blue".
      const label = /^(?:[-+•]\s+)?([A-Z]|\d+)\s*[.—–:)-]\s*\S/u.exec(line)?.[1];
      if (label) choices.add(label);
      if (choices.size >= 2) return true;
    }
  }
  if (pendingUnnumberedQ && !hasFaqAnswer) return true;

  if (!lastBody) return false;
  if (KOREAN_REPLY_REQUEST.test(lastBody)) return true;
  if (/^(?:please |can you |could you )?(?:choose|select|pick|confirm|tell me|reply with|let me know which|provide)\b/i.test(lastBody)) return true;
  return !/^[`#"'“]/.test(lastBody) && /\p{L}/u.test(lastBody) && /[?\uFF1F]$/.test(lastBody);
}
