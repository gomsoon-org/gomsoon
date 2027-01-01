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

function project(msg: TimelineRow) {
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
    if (!msg.streaming && (msg.sourceId || end < msg.text.length) && !blocks.some(b => b.question) && !/[?？]|❓/.test(text)) {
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

type TimelineRow = ChatMessage & { sourceId?: string; segmentKey?: string };

const foldedRows = new WeakMap<ChatMessage, TimelineRow>();

function reuseFoldedRow(steer: ChatMessage, row: TimelineRow): TimelineRow {
  const previous = foldedRows.get(steer);
  if (previous && previous.text === row.text && previous.segmentKey === row.segmentKey &&
      previous.timestamp === row.timestamp && previous.omitted?.textChars === row.omitted?.textChars &&
      previous.toolCalls.length === row.toolCalls.length && row.toolCalls.every((c, i) => previous.toolCalls[i] === c) &&
      previous.thoughts?.length === row.thoughts?.length && !row.thoughts?.some((t, i) => previous.thoughts?.[i] !== t)) {
    return previous;
  }
  foldedRows.set(steer, row);
  return row;
}

/** Split only the view. History, retries and file requests still use one runtime reply. */
export function timelineSegments(messages: readonly ChatMessage[]): readonly TimelineRow[] {
  if (!messages.some(m => m.steerAt)) return messages;
  const replies = new Map<string, TimelineRow>(messages.filter(m => m.role === "assistant").map(m => [m.id, m]));
  const rows: TimelineRow[] = [];
  const tails = new Map<string, TimelineRow>();
  for (const message of messages) {
    const cut = message.role === "user" && message.steerAt;
    const reply = cut && (tails.get(cut.replyId) ?? replies.get(cut.replyId));
    if (cut && reply) {
      const text = cut.openBlock ? reply.text.length : Math.max(0, cut.text - (reply.omitted?.textChars ?? 0));
      const tools = Math.max(0, cut.tools - (reply.omitted?.toolCalls ?? 0));
      // A phone may have only the tail of the original thought list.
      const thoughts = (reply.thoughts?.findIndex(t => t.id === cut.lastThoughtId) ?? -1) + 1;
      // Slice also handles a snapshot that has not received every delta yet.
      const prefix = reply.text.slice(0, text);
      const before = reply.toolCalls.slice(0, tools);
      const earlier = reply.thoughts?.slice(0, thoughts);
      if (prefix.trim() || before.length || earlier?.length) {
        rows.push(reuseFoldedRow(message, {
          id: reply.id + ":before:" + message.id, sourceId: reply.id, segmentKey: reply.segmentKey ?? reply.id,
          role: "assistant", provider: reply.provider, timestamp: reply.timestamp, startedAt: reply.startedAt,
          endedAt: message.timestamp, streaming: false, text: prefix, toolCalls: before,
          thoughts: earlier, omitted: reply.omitted,
        }));
      }
      // The plan is updated in place throughout a run, so keep it on the active segment.
      tails.set(reply.id, {
        ...reply, segmentKey: message.id + ":after", timestamp: message.timestamp, startedAt: message.timestamp,
        text: reply.text.slice(text), toolCalls: reply.toolCalls.slice(tools),
        thoughts: reply.thoughts?.slice(thoughts),
        omitted: { textChars: Math.max(cut.text, reply.omitted?.textChars ?? 0),
          toolCalls: Math.max(cut.tools, reply.omitted?.toolCalls ?? 0) },
      });
    }
    rows.push(tails.get(message.id) ?? message);
  }
  return rows;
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
  if (/^(commandexecution|command_execution|bash|shell|exec_command|run_command|terminal)$/.test(n)) return "command";
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|read_resource|list_dir|find_by_name|ls)$/.test(n)) return "read";
  if (/^(edit|edit_file|write|write_file|write_to_file|multi_edit|replace_file_content|multi_replace_file_content|filechange|file_change|notebookedit|apply_patch)$/.test(n)) {
    return "edit";
  }
  if (/search|grep|glob|websearch|web_search|webfetch|web_fetch|fetch/.test(n)) return "search";
  if (/^(agent|task|invoke_subagent|subagent|swarm|run_workflow)$/.test(n) || /(^|[/:_])(create_agent|send_agent_message)$/.test(n)) return "subagent";
  if (/^(update_steps|todowrite|todo_write|taskcreate|task_create|taskupdate|task_update|plan|update_plan)$/.test(n)) return "plan";
  return "other";
}

function shortTarget(raw: string, max = 64): string {
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function shortPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : trimmed;
}

export function activeActionLabel(call: ChatToolCall): string {
  const kind = inferToolKind(call);
  const rawSummary = call.summary.trim();
  const summary = rawSummary.startsWith("{") || rawSummary.startsWith("[") ? "" : rawSummary;
  if (kind === "command") return summary ? `Running ${shortTarget(summary)}` : "Running command";
  if (kind === "read") return summary ? `Reading ${shortPath(summary)}` : "Reading file";
  if (kind === "edit") return summary ? `Editing ${shortPath(summary)}` : "Editing file";
  if (kind === "search") return summary ? `Searching ${shortTarget(summary, 48)}` : "Searching";
  if (kind === "subagent") return summary ? `Running subagent: ${shortTarget(summary, 48)}` : "Running subagent";
  if (kind === "plan") return "Updating plan";
  return summary ? `Running ${shortTarget(summary)}` : `Running ${call.name}`;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function workLabel(calls: ChatToolCall[], notes: number) {
  const active = calls.findLast(c => c.status === "running" || c.status === "pending");
  const failed = calls.filter(c => c.status === "error").length;
  const readFiles = new Set<string>();
  const editFiles = new Set<string>();
  let readFallback = 0;
  let editFallback = 0;
  let commands = 0;
  let searches = 0;
  let subagents = 0;
  let others = 0;

  for (const c of calls) {
    const kind = inferToolKind(c);
    if (kind === "plan") continue;
    const key = c.summary.trim();
    if (kind === "read") {
      if (key) readFiles.add(key);
      else readFallback++;
    } else if (kind === "edit") {
      if (key) editFiles.add(key);
      else editFallback++;
    } else if (kind === "command") {
      commands++;
    } else if (kind === "search") {
      searches++;
    } else if (kind === "subagent") {
      subagents++;
    } else {
      others++;
    }
  }

  const parts: string[] = [];
  const reads = readFiles.size + readFallback;
  const edits = editFiles.size + editFallback;
  if (reads > 0) parts.push(`read ${reads} ${reads === 1 ? "file" : "files"}`);
  if (edits > 0) parts.push(`edited ${edits} ${edits === 1 ? "file" : "files"}`);
  if (commands > 0) parts.push(`ran ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (searches > 0) parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
  if (subagents > 0) parts.push(`${subagents} ${subagents === 1 ? "subagent" : "subagents"}`);
  if (others > 0) parts.push(`${others} ${others === 1 ? "tool call" : "tool calls"}`);
  if (notes > 0 && parts.length === 0) parts.push(`${notes} ${notes === 1 ? "update" : "updates"}`);

  const summary = parts.length > 0
    ? parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1) + (parts.length > 1 ? `, ${parts.slice(1).join(", ")}` : "")
    : "";
  const text = active ? activeActionLabel(active) : summary;
  return { failed, text, summary };
}
