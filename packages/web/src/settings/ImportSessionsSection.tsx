import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  NATIVE_SESSION_PROVIDERS,
  type ImportAllActiveSessionsResponse,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
} from "@gomsoon/protocol";
import { fetchNativeSessions, importAllActiveSessions } from "../api";
import {
  PROVIDER_DISPLAY,
  buildBulkImportSummary,
  sumPendingActiveSessions,
} from "../sessions-view-model";
import { ImportIcon, RefreshIcon } from "./icons";

const PROVIDER_PATHS: Record<NativeSessionProvider, string> = {
  claude: "~/.claude",
  codex: "~/.codex/sessions",
  antigravity: "~/.gemini/antigravity-cli",
};

interface ImportSessionsSectionProps {
  rowClass: (controlId: string, opts?: { col?: boolean; stackMobile?: boolean }) => string;
  onSessionsImported?: (result: ImportAllActiveSessionsResponse) => Promise<void> | void;
  onBackToWorkspace: () => void;
}

export function ImportSessionsSection({
  rowClass,
  onSessionsImported,
  onBackToWorkspace,
}: ImportSessionsSectionProps) {
  const [listing, setListing] = useState<NativeSessionsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [resultBanner, setResultBanner] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const scanSeqRef = useRef(0);

  const scan = useCallback(async (providers?: NativeSessionProvider[]) => {
    const seq = ++scanSeqRef.current;
    setLoading(true);
    setScanError(null);
    try {
      const next = await fetchNativeSessions(providers ? { providers } : undefined);
      if (seq === scanSeqRef.current) {
        setListing(next);
      }
    } catch (err) {
      if (seq === scanSeqRef.current) {
        setScanError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === scanSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void scan();
    return () => {
      scanSeqRef.current += 1;
    };
  }, [scan]);

  const totalPending = listing ? sumPendingActiveSessions(listing.countsByProvider) : 0;
  const uniqueProjectCount = useMemo(() => {
    if (!listing) return 0;
    return new Set(listing.sessions.map((s) => s.cwd)).size;
  }, [listing]);

  const errorByProvider = useMemo(() => {
    const map = new Map<NativeSessionProvider, string>();
    for (const err of listing?.providerErrors ?? []) {
      map.set(err.provider, err.message);
    }
    return map;
  }, [listing]);

  const handleImportAll = async () => {
    setImporting(true);
    setImportError(null);
    setResultBanner(null);
    try {
      const result = await importAllActiveSessions();
      await onSessionsImported?.(result);
      const summaryText = buildBulkImportSummary({
        importedCount: result.importedCount,
        skippedAlreadyImportedCount: result.skippedAlreadyImportedCount,
        workspacesCreated: result.workspacesCreated,
        failedCount: result.failedSessions.length,
      });
      if (result.providerErrors.length > 0) {
        const details = result.providerErrors
          .map((e) => `${PROVIDER_DISPLAY[e.provider].label}: ${e.message}`)
          .join("; ");
        setResultBanner({
          kind: "error",
          text: `${summaryText} — Provider scan errors: ${details}`,
        });
      } else {
        setResultBanner({
          kind: result.failedSessions.length > 0 ? "error" : "success",
          text: summaryText,
        });
      }
      await scan();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const summaryTitle = loading && !listing
    ? "Scanning local CLI sessions…"
    : importing
      ? `Importing ${totalPending} active ${totalPending === 1 ? "session" : "sessions"}…`
      : totalPending > 0
        ? `${totalPending} active CLI ${totalPending === 1 ? "session" : "sessions"} ready to import`
        : listing && listing.filteredAlreadyImportedCount > 0
          ? "All active CLI sessions are already imported"
          : "No new active CLI sessions found";

  const summaryDesc = loading && !listing
    ? "Checking ~/.claude, ~/.codex/sessions, and ~/.gemini/antigravity-cli for non-archived conversations."
    : importing
      ? "Saving read-only transcript snapshots and matching workspaces…"
      : totalPending > 0
        ? `Scans non-archived conversations from Claude Code, Codex, and Antigravity on this host.${
            listing && listing.filteredAlreadyImportedCount > 0
              ? ` ${listing.filteredAlreadyImportedCount} already imported will be skipped.`
              : ""
          }`
        : listing && listing.filteredAlreadyImportedCount > 0
          ? `${listing.filteredAlreadyImportedCount} active ${
              listing.filteredAlreadyImportedCount === 1 ? "session is" : "sessions are"
            } already in Gomsoon. Archived CLI sessions are automatically excluded.`
          : "Archived CLI sessions are automatically excluded. Click Rescan after starting a conversation in a local CLI.";

  return (
    <div className="gm-setting-stack">
      {resultBanner && (
        <div className={`gm-banner ${resultBanner.kind}`} role="status">
          <span>{resultBanner.text}</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              className="gm-primary-btn gm-small-btn"
              onClick={onBackToWorkspace}
            >
              Back to workspace
            </button>
            <button
              type="button"
              className="gm-ghost-btn gm-small-btn"
              onClick={() => setResultBanner(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {scanError && (
        <div className="gm-banner error" role="alert">
          <span>
            <strong>Scan failed:</strong> {scanError}
          </span>
          <button
            type="button"
            className="gm-ghost-btn gm-small-btn"
            disabled={loading}
            onClick={() => void scan()}
          >
            Retry
          </button>
        </div>
      )}

      {listing && listing.providerErrors.length > 0 && (
        <div className="gm-banner error" role="alert">
          <div>
            {listing.providerErrors.map((err) => (
              <div key={err.provider}>
                <strong>{PROVIDER_DISPLAY[err.provider].label}:</strong> {err.message}
              </div>
            ))}
          </div>
          <button
            type="button"
            className="gm-ghost-btn gm-small-btn"
            disabled={loading}
            onClick={() => void scan()}
          >
            Retry
          </button>
        </div>
      )}

      {importError && (
        <div className="gm-banner error" role="alert">
          <span>
            <strong>Import failed:</strong> {importError}
          </span>
          <button
            type="button"
            className="gm-ghost-btn gm-small-btn"
            onClick={() => setImportError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div
        className={rowClass("ctrl-import-cli-sessions", { stackMobile: true })}
        data-control-id="ctrl-import-cli-sessions"
        tabIndex={-1}
      >
        <div>
          <div className="gm-setting-label">
            <span>{summaryTitle}</span>
            {loading && <span className="gm-pill">Scanning…</span>}
            {!loading && totalPending > 0 && (
              <span className="gm-pill ok">
                {uniqueProjectCount} {uniqueProjectCount === 1 ? "project" : "projects"}
              </span>
            )}
          </div>
          <div className="gm-setting-desc">{summaryDesc}</div>
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            className="gm-ghost-btn"
            disabled={loading || importing}
            onClick={() => void scan()}
          >
            <RefreshIcon size={14} />
            <span>Rescan</span>
          </button>
          <button
            type="button"
            className="gm-primary-btn"
            disabled={loading || importing || totalPending === 0}
            onClick={() => void handleImportAll()}
          >
            <ImportIcon size={14} />
            <span>
              {importing
                ? "Importing…"
                : totalPending > 0
                  ? `Import ${totalPending} ${totalPending === 1 ? "session" : "sessions"}`
                  : "Import sessions"}
            </span>
          </button>
        </div>
      </div>

      {NATIVE_SESSION_PROVIDERS.map((provider) => {
        const display = PROVIDER_DISPLAY[provider];
        const failedMsg = errorByProvider.get(provider);
        const count = listing ? listing.countsByProvider[provider] : null;
        return (
          <div key={provider} className="gm-setting-row">
            <div>
              <div className="gm-setting-label">{display.label}</div>
              <div className="gm-setting-desc gm-mono">{PROVIDER_PATHS[provider]}</div>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
              {loading && count === null ? (
                <span className="gm-pill">Scanning…</span>
              ) : failedMsg ? (
                <span className="gm-pill warn">Scan error</span>
              ) : (count ?? 0) > 0 ? (
                <span className="gm-pill ok">{count} new</span>
              ) : (
                <span className="gm-pill">Up to date</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
