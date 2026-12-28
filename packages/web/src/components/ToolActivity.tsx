import { MarkdownContent } from "./MarkdownContent";
import type { ChatToolCall } from "@gomsoon/protocol";

function ToolDetails({ call }: { call: ChatToolCall }) {
  return <details className="ws-tool-card">
    <summary>
      <span className="ws-tool-summary-left">
        <span className={`ws-dot ${call.status}`} aria-hidden="true" />
        <strong className="gm-mono">{call.name}</strong>
        {call.summary && <span className="gm-mono ws-tool-target">{call.summary}</span>}
      </span>
      <span className="gm-mono ws-tool-status">{call.status}</span>
    </summary>
    {(call.input || call.output) && <div className="ws-tool-body gm-mono">
      {call.input && <div><div className="ws-tool-section-label">Input</div><pre>{call.input}</pre></div>}
      {call.output && <div><div className="ws-tool-section-label">Output</div><pre>{call.output}</pre></div>}
    </div>}
  </details>;
}

export function ToolActivity({ calls, streaming, work, notes, cwd }: {
  calls: ChatToolCall[];
  streaming: boolean;
  work: { text: string; failed: number };
  notes: string[];
  cwd?: string;
}) {
  const working = streaming || calls.some(c => c.status === "pending" || c.status === "running");
  const status = working ? "Working" : work.failed ? "Finished with errors" : "Completed";
  const summary = status + " · " + calls.length + (calls.length === 1 ? " action" : " actions");
  return <details className="ws-activity">
    <summary>
      <span>{summary} · {work.text}</span>
      {work.failed > 0 && <strong>{work.failed} failed</strong>}
    </summary>
    {notes.map((text, i) => <MarkdownContent key={i} text={text} cwd={cwd} />)}
    {calls.map(c => <ToolDetails key={c.id} call={c} />)}
  </details>;
}
