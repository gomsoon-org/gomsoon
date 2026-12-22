import type { ImportedSessionRecord, SessionTranscript } from "@gomsoon/protocol";
import { PROVIDER_DISPLAY, formatRelativeTime } from "../sessions-view-model";

export interface TranscriptViewerProps {
  session: ImportedSessionRecord;
  transcript: SessionTranscript | null;
  loading: boolean;
  error: string | null;
  onSyncActive: () => void;
  onArchive: (sessionId: string) => void;
}

export function TranscriptViewer({
  session,
  transcript,
  loading,
  error,
  onSyncActive,
  onArchive,
}: TranscriptViewerProps) {
  const providerMeta = PROVIDER_DISPLAY[session.provider];

  return (
    <div>
      <header className="gm-stage-header">
        <div>
          <h1 className="gm-stage-title">{session.title}</h1>
          <div className="gm-stage-sub">
            <span style={{ color: providerMeta.accent, fontWeight: 600 }}>
              {providerMeta.label}
            </span>
            <span>·</span>
            <span className="gm-mono">{session.cwd}</span>
            <span>·</span>
            <span>Updated {formatRelativeTime(session.updatedAt)}</span>
            <span>·</span>
            <span>Read-only snapshot</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="gm-ghost-btn" onClick={onSyncActive}>
            Sync active sessions
          </button>
          <button
            type="button"
            className="gm-ghost-btn"
            onClick={() => onArchive(session.id)}
          >
            Archive
          </button>
        </div>
      </header>

      {error && (
        <div className="gm-banner error" role="alert">
          <span>Could not load transcript: {error}</span>
        </div>
      )}

      {loading ? (
        <div className="gm-summary-box" role="status">
          Loading saved conversation snapshot…
        </div>
      ) : transcript ? (
        <>
          {transcript.truncated && (
            <div className="gm-banner info" role="note">
              <span>
                Showing the latest {transcript.messages.length}
                {transcript.totalMessages ? ` of ${transcript.totalMessages}` : ""} messages
                (long entries trimmed for speed).
              </span>
            </div>
          )}

          {transcript.messages.length === 0 ? (
            <div className="gm-summary-box">
              No readable messages were recorded in this snapshot.
            </div>
          ) : (
            <section className="gm-transcript-list" aria-label="Imported conversation transcript">
              {transcript.messages.map((msg) => (
                <article key={msg.id} className={`gm-msg ${msg.role}`}>
                  <div className="gm-msg-head">
                    <strong>{msg.role === "user" ? "You" : providerMeta.label}</strong>
                    {msg.timestamp && (
                      <span className="gm-mono">
                        {new Date(msg.timestamp).toLocaleString()}
                      </span>
                    )}
                  </div>
                  <p className="gm-msg-body">{msg.text}</p>
                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="gm-tools">
                      {msg.toolCalls.map((tc) => (
                        <details key={tc.id} className="gm-tool-card">
                          <summary className="gm-mono">
                            Tool · {tc.name} ({tc.status})
                          </summary>
                          {tc.summary && <p className="gm-mono">{tc.summary}</p>}
                        </details>
                      ))}
                    </div>
                  )}
                </article>
              ))}
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
