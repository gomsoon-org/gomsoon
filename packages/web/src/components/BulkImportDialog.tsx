import { useEffect, useMemo, useRef } from "react";
import {
  NATIVE_SESSION_PROVIDERS,
  type NativeSessionProvider,
  type NativeSessionsListResponse,
} from "@gomsoon/protocol";
import { PROVIDER_DISPLAY, sumPendingActiveSessions } from "../sessions-view-model";

export interface BulkImportDialogProps {
  open: boolean;
  loading: boolean;
  importing: boolean;
  listing: NativeSessionsListResponse | null;
  scanError: string | null;
  importError: string | null;
  onClose: () => void;
  onRetryScan: (providers?: NativeSessionProvider[]) => void;
  onImportAll: () => void;
}

export function BulkImportDialog({
  open,
  loading,
  importing,
  listing,
  scanError,
  importError,
  onClose,
  onRetryScan,
  onImportAll,
}: BulkImportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", importing ? "none" : "any");
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, importing]);

  // Progressive-enhancement click-outside fallback when native closedBy is unavailable (Safari).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      );
    };

    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && !importing) {
        onClose();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, [importing, onClose]);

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

  return (
    <dialog
      ref={dialogRef}
      className="gm-dialog"
      aria-labelledby="bulk-import-title"
      onCancel={(e) => {
        if (importing) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
    >
      <div className="gm-dialog-card">
        <header className="gm-dialog-header">
          <div>
            <h1 id="bulk-import-title" className="gm-dialog-title">
              Import Active CLI Sessions
            </h1>
            <p className="gm-dialog-sub">
              Imports all non-archived sessions across your local CLIs at once
            </p>
          </div>
          <button
            type="button"
            className="gm-ghost-btn"
            disabled={importing}
            onClick={onClose}
          >
            Close
          </button>
        </header>

        <div className="gm-dialog-body">
          {scanError && (
            <div className="gm-banner error" role="alert" style={{ marginBottom: 0 }}>
              <span>
                <strong>Scan failed:</strong> {scanError}
              </span>
              <button
                type="button"
                className="gm-ghost-btn"
                disabled={loading}
                onClick={() => onRetryScan()}
              >
                Retry
              </button>
            </div>
          )}

          {listing && listing.providerErrors.length > 0 && (
            <div className="gm-banner error" role="alert" style={{ marginBottom: 0 }}>
              <div>
                {listing.providerErrors.map((err) => (
                  <div key={err.provider}>
                    <strong>{PROVIDER_DISPLAY[err.provider].label}:</strong> {err.message}
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="gm-ghost-btn"
                disabled={loading}
                onClick={() => onRetryScan()}
              >
                Retry
              </button>
            </div>
          )}

          {importError && (
            <div className="gm-banner error" role="alert" style={{ marginBottom: 0 }}>
              <span>
                <strong>Import failed:</strong> {importError}
              </span>
            </div>
          )}

          <div className="gm-provider-grid">
            {NATIVE_SESSION_PROVIDERS.map((provider) => {
              const display = PROVIDER_DISPLAY[provider];
              const failed = errorByProvider.has(provider);
              const count = listing ? listing.countsByProvider[provider] : null;
              return (
                <div
                  key={provider}
                  className={`gm-provider-card${failed ? " errored" : ""}`}
                >
                  <div
                    style={{
                      fontSize: 12,
                      fontWeight: 650,
                      color: display.accent,
                    }}
                  >
                    {display.label}
                  </div>
                  <div className="gm-provider-count gm-mono">
                    {loading && count === null ? "…" : failed ? "—" : (count ?? 0)}
                  </div>
                  <div style={{ fontSize: 11.5, color: "#939cad", marginTop: 2 }}>
                    {failed ? "Scan error" : "active sessions"}
                  </div>
                </div>
              );
            })}
          </div>

          {loading ? (
            <div className="gm-summary-box" role="status">
              Scanning <code className="gm-mono">~/.claude</code>,{" "}
              <code className="gm-mono">~/.codex</code>, and{" "}
              <code className="gm-mono">~/.gemini/antigravity-cli</code> for active sessions…
            </div>
          ) : importing ? (
            <div
              className="gm-summary-box"
              role="status"
              style={{
                borderColor: "rgba(229, 154, 75, 0.4)",
                background: "rgba(229, 154, 75, 0.08)",
                color: "#f6c082",
              }}
            >
              Importing {totalPending} active sessions and saving read-only transcript snapshots…
            </div>
          ) : totalPending === 0 ? (
            <div className="gm-summary-box">
              {listing && listing.filteredAlreadyImportedCount > 0
                ? `All active CLI sessions are already imported (${listing.filteredAlreadyImportedCount} already imported).`
                : "No new active CLI sessions found. Archived CLI sessions are automatically excluded."}
            </div>
          ) : (
            <div className="gm-summary-box">
              <strong>{totalPending} active sessions</strong> across{" "}
              <strong>
                {uniqueProjectCount} project {uniqueProjectCount === 1 ? "folder" : "folders"}
              </strong>{" "}
              will be imported into matching workspaces (existing workspaces are reused automatically;
              archived sessions are excluded).
              {listing && listing.filteredAlreadyImportedCount > 0
                ? ` ${listing.filteredAlreadyImportedCount} already imported will be skipped.`
                : ""}
            </div>
          )}

          <div className="gm-dialog-actions">
            <button
              type="button"
              className="gm-ghost-btn"
              disabled={importing}
              onClick={onClose}
              autoFocus
            >
              Not now
            </button>
            <button
              type="button"
              className="gm-primary-btn"
              disabled={loading || importing || totalPending === 0}
              onClick={onImportAll}
            >
              {importing
                ? "Importing…"
                : `Import all ${totalPending} active ${totalPending === 1 ? "session" : "sessions"}`}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
