import type { ChatMessage, ChatToolCall, ChatToolKind } from "@gomsoon/protocol";

interface Part {
  text: string;
  id: string;
  number?: string;
  question: boolean;
}

const numbered = /^(?:❓\s*)?Q\s*(\d+)\s*(?:[.．:：)\-—]|$)/i;
const englishChoice = /^(?:should (?:i|we)|can (?:i|you)|could you|would you|do you|which|what .*(?:you|prefer)|are you|shall (?:i|we)|Q:)/i;
const instruction = /^please (?:choose|select|confirm)/i;

function parts(text: string, messageId: string, offset: number): Part[] {
  const result: Part[] = [];
  let fence = "";
  let start = 0;
  let cursor = 0;
  let number: string | undefined;
  let question = false;
  function flush(end: number) {
    const content = text.slice(start, end);
    if (content.trim()) result.push({ text: content, question, number, id: messageId + ":" + (offset + start) });
    start = end;
  }
  for (const raw of text.split("\n")) {
    const pos = cursor;
    cursor += raw.length + 1;
    const marker = raw.trimStart().match(/^(\x60{3,}|~{3,})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      continue;
    }
    if (fence || /^(?: {4}|\s*>)/.test(raw)) continue;
    const line = raw.replace(/[*_#]/g, "").trim();
    const label = numbered.exec(line);
    if (/^(?:example|➡)/i.test(line)) continue;
    const confirmed = !/[?？]$/.test(line) && /(?:✅|(?:^|[\s—\-:(])(?:confirmed|decided|\uD655\uC815)(?:\s*$|[.)]))/iu.test(line);
    if (label && !confirmed && !/^Q\s*\d+\s*[:：]\s*[A-Z](?:\+[A-Z])?$/i.test(line)) {
      flush(pos);
      number = label[1];
      question = true;
      continue;
    }
    // Use position and option markers for localized prompts. Even unclassified
    // questions remain visible when earlier progress is folded.
    const prompt = line.replace(/[?？]$/, "");
    const localized = /\p{Script=Hangul}|\p{Script=Han}|\p{Script=Hiragana}/u.test(prompt)
      && /^\s*(?:$|➡|[A-Z][.) ]|❓|Q\d)/u.test(text.slice(cursor));
    const asks = prompt !== line && (englishChoice.test(prompt) || localized);
    if (instruction.test(line) || asks) {
      if (!question || (!number && asks)) flush(pos);
      question = true;
    }
  }
  flush(text.length);
  return result;
}

function project(msg: ChatMessage) {
  const visible: Part[] = [];
  const notes: string[] = [];
  // Only split at recorded tool boundaries. Old and truncated transcripts may lack them.
  let start = 0;
  const cuts = new Set<number>();
  const lastContent = msg.text.trimEnd().length;
  for (const call of msg.toolCalls) {
    const at = (call.textOffset ?? 0) - (msg.omitted?.textChars ?? 0);
    if (at > 0 && msg.text.startsWith("\n\n", at) && at < lastContent) cuts.add(at);
  }
  for (const end of [...cuts, msg.text.length]) {
    if (end <= start) continue;
    const text = msg.text.slice(start, end);
    const blocks = parts(text, msg.id, start);
    if (end < msg.text.length && !blocks.some(b => b.question) && !/[?？]|❓/.test(text)) {
      notes.push(text);
    } else {
      visible.push(...blocks);
    }
    start = end;
  }
  return { visible, notes };
}

const missingAnswer = /(?:^|[\s/:：—\-·])(?:no answer|skip|undecided|\uB2F5\s*\uC5C6\uC74C|\uBBF8\uC751\uB2F5|\uAC74\uB108\uB6F0\uAE30|\uBCF4\uB958)(?:$|[\s/—\-,.!])/i;

function applyAnswer(pending: Map<string, Part>, text: string) {
  const reply = text.trim();
  if (!reply) return;
  if (/^(?:all|every question)\s+(?:[a-z](?:\+[a-z])?|yes)[.!]?$/i.test(reply)) {
    pending.clear();
    return;
  }
  const answers = [...reply.matchAll(/(?:^|[\s,;])q\s*(\d+(?:\s*,\s*\d+)*)(?=\s|[:：.)]|$)/gi)];
  for (const [i, match] of answers.entries()) {
    const raw = reply.slice(match.index! + match[0].length, answers[i + 1]?.index).trim();
    const body = raw.replace(/^[\s:：.)-]+|[\s,;]+$/g, "");
    if (!body || missingAnswer.test(body) || /[?？]$/i.test(body)) continue;
    for (const num of match[1].split(",")) {
      const trimmed = num.trim();
      for (const item of [...pending.values()]) {
        if (item.number === trimmed) pending.delete(item.id);
      }
    }
  }
  if (!answers.length && pending.size === 1 && !missingAnswer.test(reply) && !/[?？]$/.test(reply)) {
    pending.clear();
  }
}

// Immutable stream updates reuse past messages, even while a new reply streams.
const projections = new WeakMap<ChatMessage, ReturnType<typeof project>>();

export function conversation(messages: readonly ChatMessage[]) {
  const replies = new Map<string, ReturnType<typeof project>>();
  const pending = new Map<string, Part>();
  for (const msg of messages) {
    if (msg.plugin) continue;
    if (msg.role === "user") applyAnswer(pending, msg.text);
    if (msg.role !== "assistant") continue;
    let reply = projections.get(msg);
    if (!reply) {
      reply = project(msg);
      projections.set(msg, reply);
    }
    replies.set(msg.id, reply);
    if (msg.text.trim()) pending.clear();
    for (const part of reply.visible) {
      if (part.question) pending.set(part.id, part);
    }
  }
  return { replies, pending };
}

export function inferToolKind(call: Pick<ChatToolCall, "name" | "kind">): ChatToolKind {
  if (call.kind) return call.kind;
  const n = call.name.trim().toLowerCase();
  if (/^(commandexecution|bash|shell|exec_command|run_command|terminal)$/.test(n)) return "command";
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|read_resource)$/.test(n)) return "read";
  if (/^(edit|write|filechange|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|notebookedit)$/.test(n)) {
    return "edit";
  }
  if (/search|grep|glob|find_by_name|list_dir/.test(n)) return "search";
  if (/^(agent|task|invoke_subagent|subagent)$/.test(n)) return "subagent";
  if (/^(todowrite|update_steps|update_plan|plan)$/.test(n)) return "plan";
  return "other";
}

const KIND_WORK_LABEL: Record<ChatToolKind, string> = {
  command: "command",
  read: "file read",
  edit: "edit",
  search: "search",
  subagent: "subagent",
  plan: "plan",
  other: "tool call",
};

export function workLabel(calls: ChatToolCall[], notes: number) {
  const active = calls.findLast(c => c.status === "running" || c.status === "pending");
  const failed = calls.filter(c => c.status === "error").length;
  const label = (call: ChatToolCall) => KIND_WORK_LABEL[inferToolKind(call)];
  const counts = new Map<string, number>();
  for (const c of calls) {
    const name = label(c);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (notes) counts.set("update", notes);
  const summary = [...counts].map(([name, count]) => {
    const suffix = count === 1 ? "" : name === "search" ? "es" : "s";
    return count + " " + name + suffix;
  });
  const text = active ? "Running " + label(active) : summary.join(" · ");
  return { failed, text };
}
