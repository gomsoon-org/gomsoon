import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  DEFAULT_RELAY_URL,
  type PairedDevice,
  type PairingOfferResponse,
  type RelayConnectionStatus,
  type RelayStatusSnapshot,
} from "@gomsoon/protocol";
import {
  createPairingOffer,
  disconnectRemoteHost,
  fetchRelayStatus,
  getActiveRemoteHost,
  isNativeMobileRuntime,
  pairWithRemoteOffer,
  reconnectRelay,
  revokePairedDevice,
  rotateRelayRoute,
  subscribeRemoteConnectionStatus,
  subscribeRemoteHost,
  type StoredRemoteHost,
} from "../api";
import { formatRelativeTime } from "../sessions-view-model";
import { QrScanScreen } from "../components/QrScanScreen";

export interface RemoteAccessSectionProps {
  relayUrl: string;
  relayUrlError?: string;
  savingConfig: boolean;
  liveRelayStatus: RelayStatusSnapshot | null;
  livePairedDevices: PairedDevice[] | null;
  rowClass: (controlId: string, opts?: { col?: boolean; stackMobile?: boolean }) => string;
  onRelayUrlChange: (next: string) => void;
  onSaveRelayUrl: () => void;
  onBanner: (banner: { kind: "success" | "error" | "info"; text: string } | null) => void;
  /** A scanned pairing link, which the app asks the user to confirm before pairing. */
  onScannedLink: (uri: string) => void;
}

function statusBadgeTone(status: RelayConnectionStatus): "ok" | "warn" | "err" | "idle" {
  if (status === "connected") return "ok";
  if (status === "connecting" || status === "reconnecting") return "warn";
  if (status === "error") return "err";
  return "idle";
}

function formatRelayStatusLabel(snapshot: RelayStatusSnapshot | null): string {
  if (!snapshot) return "Relay off";
  if (snapshot.status === "connected") return "Relay connected · E2EE";
  if (snapshot.status === "reconnecting") {
    return snapshot.reconnectAttempt > 0
      ? `Reconnecting (attempt ${snapshot.reconnectAttempt})…`
      : "Reconnecting…";
  }
  if (snapshot.status === "connecting") return "Connecting to relay…";
  if (snapshot.status === "error") return "Relay unreachable";
  return "Relay off";
}

function shortFingerprint(fp: string): string {
  if (fp.length <= 24) return fp;
  return `${fp.slice(0, 15)}…${fp.slice(-6)}`;
}

function shortRouteId(routeId: string): string {
  if (routeId.length <= 20) return routeId;
  return `${routeId.slice(0, 11)}…${routeId.slice(-6)}`;
}

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const remainingSec = Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000);
  if (Number.isNaN(remainingSec) || remainingSec <= 0) {
    return "Expired — generate a new QR code";
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `Expires in ${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function RemoteAccessSection({
  relayUrl,
  relayUrlError,
  savingConfig,
  liveRelayStatus,
  livePairedDevices,
  rowClass,
  onRelayUrlChange,
  onSaveRelayUrl,
  onBanner,
  onScannedLink,
}: RemoteAccessSectionProps) {
  const [remoteHost, setRemoteHost] = useState<StoredRemoteHost | null>(() =>
    getActiveRemoteHost(),
  );
  const nativeMobile = isNativeMobileRuntime();
  const isUnpairedMobileClient = nativeMobile && !remoteHost;
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [relayStatus, setRelayStatus] = useState<RelayStatusSnapshot | null>(liveRelayStatus);
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>(livePairedDevices ?? []);
  const [loadingRelay, setLoadingRelay] = useState(false);

  const [offerRes, setOfferRes] = useState<PairingOfferResponse | null>(null);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  // Set after the last device is revoked: the Mac stays off the relay until a new code is asked for.
  const [qrClosed, setQrClosed] = useState(false);
  const [generatingOffer, setGeneratingOffer] = useState(false);
  const autoOfferRelayRef = useRef<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [confirmRotateRoute, setConfirmRotateRoute] = useState(false);
  const [rotatingRoute, setRotatingRoute] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const [pairUriInput, setPairUriInput] = useState("");
  const [pairDeviceName, setPairDeviceName] = useState(() =>
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)
      ? "Android Phone"
      : "Gomsoon Browser",
  );
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [scanning, setScanning] = useState(false);
  const pairInputRef = useRef<HTMLInputElement>(null);

  // Accessible copy feedback (modern-web-guidance: separate live region + VoiceOver repeat dedup)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [copyLiveMessage, setCopyLiveMessage] = useState("");
  const copyTimerRef = useRef<number | null>(null);
  const lastAnnouncementRef = useRef("");

  useEffect(() => subscribeRemoteHost(setRemoteHost), []);
  useEffect(() => subscribeRemoteConnectionStatus(setRemoteConnected), []);

  useEffect(() => {
    if (liveRelayStatus) setRelayStatus(liveRelayStatus);
  }, [liveRelayStatus]);

  useEffect(() => {
    if (livePairedDevices) setPairedDevices(livePairedDevices);
  }, [livePairedDevices]);

  const loadLocalRelayState = useCallback(async () => {
    if (remoteHost || nativeMobile) return;
    setLoadingRelay(true);
    try {
      const data = await fetchRelayStatus();
      setRelayStatus(data.status);
      setPairedDevices(data.pairedDevices);
    } catch {
      // Daemon offline or remote mode
    } finally {
      setLoadingRelay(false);
    }
  }, [nativeMobile, remoteHost]);

  useEffect(() => {
    void loadLocalRelayState();
  }, [loadLocalRelayState]);

  const handleGenerateOffer = useCallback(
    async (rotate: boolean) => {
      if (remoteHost || nativeMobile) return;
      setGeneratingOffer(true);
      setOfferError(null);
      setQrClosed(false);
      try {
        const res = await createPairingOffer({ rotate });
        setOfferRes(res);
        setRelayStatus(res.relayStatus);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not generate pairing QR";
        setOfferError(msg);
        onBanner({ kind: "error", text: msg });
      } finally {
        setGeneratingOffer(false);
      }
    },
    [nativeMobile, remoteHost, onBanner],
  );

  // Auto-generate initial QR offer once per configured relayUrl (never loops on error)
  useEffect(() => {
    if (remoteHost || nativeMobile) return;
    if (!relayStatus?.relayUrl) {
      autoOfferRelayRef.current = null;
      setOfferRes(null);
      setOfferError(null);
      setQrDataUrl(null);
      return;
    }
    if (autoOfferRelayRef.current === relayStatus.relayUrl) {
      return;
    }
    autoOfferRelayRef.current = relayStatus.relayUrl;
    void handleGenerateOffer(false);
  }, [remoteHost, relayStatus, handleGenerateOffer]);

  // Render crisp SVG QR code as data URL (never dangerouslySetInnerHTML)
  useEffect(() => {
    if (!offerRes?.uri) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toString(offerRes.uri, {
      type: "svg",
      margin: 1,
      width: 160,
      color: { dark: "#101216", light: "#ffffff" },
    })
      .then((svg) => {
        if (!cancelled) {
          setQrDataUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
        }
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [offerRes?.uri]);

  // Tick expiry countdown every second while an offer is displayed
  useEffect(() => {
    if (!offerRes?.offer.expiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [offerRes?.offer.expiresAt]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyPairingUri = async () => {
    if (!offerRes?.uri) return;
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    let ok = false;
    try {
      await navigator.clipboard.writeText(offerRes.uri);
      ok = true;
    } catch {
      ok = false;
    }
    setCopyState(ok ? "copied" : "failed");
    let msg = ok ? "Copied" : "Copy failed";
    if (msg === lastAnnouncementRef.current) {
      msg += "\u00A0";
    }
    lastAnnouncementRef.current = msg;
    setCopyLiveMessage(msg);
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState("idle");
      setCopyLiveMessage("");
      copyTimerRef.current = null;
    }, 2000);
  };

  const handleReconnect = async () => {
    setReconnecting(true);
    try {
      const next = await reconnectRelay();
      setRelayStatus(next);
      onBanner({ kind: "info", text: "Triggered immediate relay reconnect." });
    } catch (err) {
      onBanner({
        kind: "error",
        text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setReconnecting(false);
    }
  };

  const handleRevokeDevice = async (device: PairedDevice) => {
    setRevokingId(device.id);
    try {
      await revokePairedDevice(device.id);
      setPairedDevices((prev) => prev.filter((d) => d.id !== device.id));
      setConfirmRevokeId(null);
      onBanner({
        kind: "info",
        text: `Revoked "${device.name}" and closed its connection. Terminals and turns it started keep running on this Mac.`,
      });
      // Revoking also cancels unused pairing links, including the one on screen.
      if (pairedDevices.some((d) => d.id !== device.id)) {
        if (offerRes) await handleGenerateOffer(false);
      } else {
        setOfferRes(null);
        setQrClosed(true);
      }
    } catch (err) {
      onBanner({
        kind: "error",
        text: `Revoke failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRevokingId(null);
    }
  };

  const handlePairRemote = async () => {
    const trimmed = pairUriInput.trim();
    if (!trimmed) {
      setPairError("Paste a gomsoon://pair#offer=… link from your Mac.");
      return;
    }
    setPairError(null);
    setPairingBusy(true);
    try {
      const host = await pairWithRemoteOffer(trimmed, pairDeviceName);
      setPairUriInput("");
      onBanner({
        kind: "success",
        text: `Paired with ${host.hostName} over Noise_NK end-to-end encryption.`,
      });
    } catch (err) {
      setPairError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairingBusy(false);
    }
  };

  const handleDisconnectHost = () => {
    disconnectRemoteHost();
    setConfirmDisconnect(false);
    onBanner({ kind: "info", text: "Disconnected from remote Mac and cleared device token." });
  };

  const handleRotateRoute = async () => {
    setRotatingRoute(true);
    try {
      const res = await rotateRelayRoute();
      setRelayStatus(res.status);
      setPairedDevices(res.pairedDevices);
      setConfirmRotateRoute(false);
      setOfferRes(null);
      setQrDataUrl(null);
      autoOfferRelayRef.current = null;
      onBanner({
        kind: "info",
        text: "Rotated relay route ID and disconnected all paired devices. Scan the new QR to re-pair.",
      });
    } catch (err) {
      onBanner({
        kind: "error",
        text: `Route rotation failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRotatingRoute(false);
    }
  };

  const badgeTone = relayStatus ? statusBadgeTone(relayStatus.status) : "idle";

  return (
    <div className="gm-remote-stack">
      {remoteHost && (
        <div className="gm-remote-notice" role="status">
          Connected to <strong>{remoteHost.hostName}</strong> via encrypted relay. Daemon
          configuration and API keys stay local-only on your Mac.
        </div>
      )}

      {!remoteHost && !isUnpairedMobileClient && relayStatus?.lastError && relayStatus.status !== "connected" && (
        <div className="gm-remote-notice err" role="alert">
          {relayStatus.lastError}
        </div>
      )}

      {/* ==================== SPLIT PAIRING STUDIO (Variant A) ==================== */}
      {isUnpairedMobileClient ? (
        <section
          className={rowClass("ctrl-remote-qr", { col: true })}
          data-control-id="ctrl-remote-qr"
          tabIndex={-1}
        >
          <div className="gm-remote-head">
            <div>
              <div className="gm-setting-label">Pair with your Mac</div>
              <div className="gm-setting-desc">
                Scan the QR code in Gomsoon on your Mac, or paste the pairing link.
              </div>
            </div>
          </div>
          <div className="gm-remote-pair-form">
            <button type="button" className="gm-primary-btn gm-scan-open" onClick={() => setScanning(true)}>
              Scan QR code
            </button>
            <div className="gm-scan-or">or paste the link</div>
            <input
              ref={pairInputRef}
              type="text"
              className="gm-input gm-mono"
              aria-label="Pairing offer link"
              placeholder="gomsoon://pair#offer=…"
              value={pairUriInput}
              onChange={(e) => setPairUriInput(e.target.value)}
            />
            <input
              type="text"
              className="gm-input"
              aria-label="This device name"
              placeholder="Device name"
              value={pairDeviceName}
              onChange={(e) => setPairDeviceName(e.target.value)}
            />
            <button
              type="button"
              className="gm-primary-btn"
              disabled={pairingBusy}
              onClick={() => void handlePairRemote()}
            >
              {pairingBusy ? "Pairing…" : "Pair & connect"}
            </button>
          </div>
          {pairError && <div className="gm-field-error">{pairError}</div>}
        </section>
      ) : remoteHost ? (
        <section
          className={rowClass("ctrl-remote-qr", { col: true })}
          data-control-id="ctrl-remote-qr"
          tabIndex={-1}
        >
          <div className="gm-remote-head">
            <div>
              <div className="gm-setting-label">{remoteHost.hostName}</div>
              <div className="gm-setting-desc gm-mono">
                {remoteHost.relayUrl} · {shortFingerprint(remoteHost.keyFingerprint)}
              </div>
            </div>
            <span className={`gm-remote-badge ${remoteConnected ? "ok" : "warn"}`}>
              <span className="gm-remote-dot" />
              {remoteConnected ? "E2EE Connected" : "Reconnecting…"}
            </span>
          </div>

          <div className="gm-remote-actions">
            {confirmDisconnect ? (
              <>
                <span style={{ fontSize: 12.5, color: "#fecaca" }}>
                  Forget this host and require QR re-pairing?
                </span>
                <button
                  type="button"
                  className="gm-danger-btn gm-small-btn"
                  onClick={handleDisconnectHost}
                >
                  Confirm disconnect
                </button>
                <button
                  type="button"
                  className="gm-ghost-btn gm-small-btn"
                  onClick={() => setConfirmDisconnect(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="gm-danger-btn"
                onClick={() => setConfirmDisconnect(true)}
              >
                Disconnect &amp; forget host
              </button>
            )}
          </div>
        </section>
      ) : (
        <section
          className={rowClass("ctrl-remote-qr", { col: true })}
          data-control-id="ctrl-remote-qr"
          tabIndex={-1}
        >
          <div className="gm-remote-head">
            <div>
              <div className="gm-setting-label">QR code device pairing</div>
              <div className="gm-setting-desc">
                Scan with your phone&apos;s camera (or copy and open the link on Android) to open an
                X25519 + ChaCha20-Poly1305 encrypted relay tunnel. Reconnects automatically after
                sleep or reopening Gomsoon.
              </div>
            </div>
            <span className={`gm-remote-badge ${badgeTone}`}>
              <span className="gm-remote-dot" />
              {loadingRelay ? "Checking relay…" : formatRelayStatusLabel(relayStatus)}
            </span>
          </div>

          <div className="gm-remote-studio">
            {qrDataUrl ? (
              <div className="gm-qr-frame">
                <img
                  src={qrDataUrl}
                  alt="Gomsoon pairing QR code"
                  width={156}
                  height={156}
                />
              </div>
            ) : (
              <div className="gm-qr-placeholder">
                <strong>
                  {offerError ? "QR unavailable" : qrClosed ? "No QR code" : "Preparing QR…"}
                </strong>
                <span>
                  {offerError ??
                    (qrClosed
                      ? "This Mac left the relay with its last device."
                      : "Generating one-time Noise_NK pairing offer…")}
                </span>
                {(offerError || qrClosed) && (
                  <button
                    type="button"
                    className="gm-ghost-btn gm-small-btn"
                    disabled={generatingOffer}
                    onClick={() => void handleGenerateOffer(false)}
                  >
                    {offerError ? "Retry" : "New QR code"}
                  </button>
                )}
              </div>
            )}

            <div className="gm-remote-studio-right">
              <div
                className={`gm-remote-relay-field${
                  rowClass("ctrl-remote-relay").includes("highlighted") ? " highlighted" : ""
                }`}
                data-control-id="ctrl-remote-relay"
                tabIndex={-1}
              >
                <label className="gm-setting-label" htmlFor="remote-relay">
                  Relay server URL
                </label>
                <div className="gm-remote-relay-bar">
                  <input
                    id="remote-relay"
                    type="url"
                    className="gm-input gm-mono"
                    placeholder={DEFAULT_RELAY_URL}
                    value={relayUrl}
                    onChange={(e) => onRelayUrlChange(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gm-primary-btn"
                    disabled={savingConfig}
                    onClick={onSaveRelayUrl}
                  >
                    {savingConfig ? "Saving…" : "Save"}
                  </button>
                  <button
                    type="button"
                    className="gm-ghost-btn"
                    disabled={reconnecting || !relayStatus || relayStatus.status === "disabled"}
                    onClick={() => void handleReconnect()}
                  >
                    {reconnecting ? "Reconnecting…" : "Reconnect"}
                  </button>
                </div>
                <div className="gm-setting-desc">
                  Leave empty to use the Gomsoon relay, or enter your own. Paired phones must pair
                  again after a change.
                </div>
                {relayUrlError && <div className="gm-field-error">{relayUrlError}</div>}
              </div>

              {relayStatus && (
                <dl className="gm-remote-kv">
                  <dt>Key</dt>
                  <dd className="gm-mono" title={relayStatus.keyFingerprint}>
                    {shortFingerprint(relayStatus.keyFingerprint)}
                  </dd>
                  <dt>Route</dt>
                  <dd className="gm-mono" title={relayStatus.routeId}>
                    {shortRouteId(relayStatus.routeId)}
                  </dd>
                </dl>
              )}

              {offerRes && (
                <>
                  <div className="gm-remote-code-bar">
                    <span className="gm-remote-code-text gm-mono" id="pairing-offer-uri">
                      {offerRes.uri}
                    </span>
                    <span className="gm-copy-wrap">
                      <button
                        type="button"
                        className="gm-ghost-btn gm-small-btn gm-copy-btn"
                        aria-label="Copy pairing link"
                        data-copied={copyState === "copied" ? "" : undefined}
                        data-failed={copyState === "failed" ? "" : undefined}
                        onClick={() => void handleCopyPairingUri()}
                      >
                        {copyState === "copied"
                          ? "Copied"
                          : copyState === "failed"
                            ? "Copy failed"
                            : "Copy link"}
                      </button>
                      <span className="gm-sr-only" role="status">
                        {copyLiveMessage}
                      </span>
                    </span>
                  </div>

                  <div className="gm-remote-actions">
                    <button
                      type="button"
                      className="gm-ghost-btn gm-small-btn"
                      disabled={generatingOffer}
                      onClick={() => void handleGenerateOffer(true)}
                    >
                      {generatingOffer ? "Rotating…" : "New QR code"}
                    </button>
                    <span className="gm-remote-expiry gm-tabular">
                      {formatCountdown(offerRes.offer.expiresAt, nowMs)}
                    </span>
                  </div>
                </>
              )}

              {relayStatus && (
                <div className="gm-remote-actions" style={{ marginTop: 4 }}>
                  {confirmRotateRoute ? (
                    <>
                      <span style={{ fontSize: 12, color: "#fecaca" }}>
                        Rotate route &amp; disconnect all paired devices?
                      </span>
                      <button
                        type="button"
                        className="gm-danger-btn gm-small-btn"
                        disabled={rotatingRoute}
                        onClick={() => void handleRotateRoute()}
                      >
                        {rotatingRoute ? "Rotating…" : "Confirm rotate"}
                      </button>
                      <button
                        type="button"
                        className="gm-ghost-btn gm-small-btn"
                        disabled={rotatingRoute}
                        onClick={() => setConfirmRotateRoute(false)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="gm-ghost-btn gm-small-btn"
                      onClick={() => setConfirmRotateRoute(true)}
                    >
                      Reset relay route
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ==================== PAIRED DEVICES ==================== */}
      {!remoteHost && !isUnpairedMobileClient && (
        <section
          className={rowClass("ctrl-remote-devices", { col: true })}
          data-control-id="ctrl-remote-devices"
          tabIndex={-1}
        >
          <div className="gm-remote-head">
            <div>
              <div className="gm-setting-label">Paired devices ({pairedDevices.length})</div>
              <div className="gm-setting-desc">
                Paired devices can run agents and terminals on this Mac, so pair only devices you
                trust. API keys, provider accounts, and daemon settings can only be changed here.
              </div>
            </div>
          </div>

          {pairedDevices.length === 0 ? (
            <div className="gm-empty-well">
              No devices paired yet. Scan the QR code above with your phone&apos;s camera or paste
              the pairing link on Android or another browser.
            </div>
          ) : (
            <div className="gm-remote-device-list">
              {pairedDevices.map((dev) => (
                <div key={dev.id} className="gm-remote-device-row">
                  <div className="gm-remote-device-main">
                    <span className="gm-remote-device-name">{dev.name}</span>
                    <span className="gm-remote-device-sub">
                      Paired {formatRelativeTime(dev.pairedAt)} · Last seen{" "}
                      {formatRelativeTime(dev.lastSeenAt)}
                    </span>
                  </div>
                  <div className="gm-remote-actions">
                    {confirmRevokeId === dev.id ? (
                      <>
                        <button
                          type="button"
                          className="gm-danger-btn gm-small-btn"
                          disabled={revokingId === dev.id}
                          onClick={() => void handleRevokeDevice(dev)}
                        >
                          {revokingId === dev.id ? "Revoking…" : "Confirm revoke"}
                        </button>
                        <button
                          type="button"
                          className="gm-ghost-btn gm-small-btn"
                          disabled={revokingId === dev.id}
                          onClick={() => setConfirmRevokeId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="gm-danger-btn gm-small-btn"
                        onClick={() => setConfirmRevokeId(dev.id)}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* ==================== COLLAPSIBLE CLIENT-SIDE PAIRING ==================== */}
      {!isUnpairedMobileClient && (
        <details className="gm-remote-client-details" open={Boolean(remoteHost)}>
          <summary className="gm-remote-client-summary">Pair this device to another Mac</summary>
          <div className="gm-remote-client-body">
            <div className="gm-setting-desc">
              Paste a one-time <code className="gm-mono">gomsoon://pair#offer=…</code> link from
              Gomsoon Desktop to connect this browser or Android app over E2EE relay.
            </div>
            <div className="gm-remote-pair-form">
              {nativeMobile && (
                <>
                  <button type="button" className="gm-primary-btn gm-scan-open" onClick={() => setScanning(true)}>
                    Scan QR code
                  </button>
                  <div className="gm-scan-or">or paste the link</div>
                </>
              )}
              <input
                ref={pairInputRef}
                type="text"
                className="gm-input gm-mono"
                aria-label="Pairing offer link"
                placeholder="gomsoon://pair#offer=…"
                value={pairUriInput}
                onChange={(e) => setPairUriInput(e.target.value)}
              />
              <input
                type="text"
                className="gm-input"
                aria-label="This device name"
                placeholder="Device name"
                value={pairDeviceName}
                onChange={(e) => setPairDeviceName(e.target.value)}
              />
              <button
                type="button"
                className="gm-primary-btn"
                disabled={pairingBusy}
                onClick={() => void handlePairRemote()}
              >
                {pairingBusy ? "Pairing…" : "Pair & connect"}
              </button>
            </div>
            {pairError && <div className="gm-field-error">{pairError}</div>}
          </div>
        </details>
      )}

      {scanning && (
        <QrScanScreen
          onClose={() => setScanning(false)}
          onPasteInstead={() => {
            setScanning(false);
            pairInputRef.current?.focus();
          }}
          onLink={(uri) => {
            setScanning(false);
            onScannedLink(uri);
          }}
        />
      )}
    </div>
  );
}
