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

export function ToolActivity({ calls, streaming }: { calls: ChatToolCall[]; streaming: boolean }) {
  const failed = calls.filter(c => c.status === "error");
  const working = streaming || calls.some(c => c.status === "pending" || c.status === "running");
  const status = working ? "Working" : failed.length ? "Finished with errors" : "Completed";
  const summary = `${status} · ${calls.length} ${calls.length === 1 ? "action" : "actions"}`;
  return <div className="ws-tool-list">
    {failed.length === calls.length ? <span className="ws-activity">{summary}</span> : <details className="ws-activity">
      <summary>{summary}</summary>
      {calls.filter(c => c.status !== "error").map(c => <ToolDetails key={c.id} call={c} />)}
    </details>}
    {failed.map(c => <ToolDetails key={c.id} call={c} />)}
  </div>;
}
