import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { prepareZXingModule } from "zxing-wasm/reader";
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { useBackHandler } from "../lib/back-stack";
import { createQrScanner, decodeQr, type QrScanner, type ScanState } from "../lib/qr-scan";
import { extractPairingOfferUri } from "../pairing-deeplink";

// The decoder's WebAssembly ships with the app; the package would otherwise fetch it from a CDN.
prepareZXingModule({ overrides: { locateFile: () => wasmUrl } });

const SCAN_EVERY_MS = 200;
/** A pairing code is dense, but a larger picture than this only makes each look slower. */
const MAX_SIDE_PX = 1000;

const PROBLEMS: Partial<Record<ScanState, string>> = {
  "wrong-code": "This QR code is not a Gomsoon pairing code.",
  denied: "Camera access is off. Allow it in the phone's settings, or paste the link.",
  unavailable: "The camera could not be opened.",
  unreadable: "The code could not be read on this phone. Paste the link instead.",
};

function openCamera(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(new Error("No camera access here"));
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
}

/** Reads the middle square of the picture, which is where the guide on screen points. */
async function readQr(video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | null> {
  const side = Math.min(video.videoWidth, video.videoHeight);
  if (side === 0) return null;
  const size = Math.min(side, MAX_SIDE_PX);
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const left = (video.videoWidth - side) / 2;
  const top = (video.videoHeight - side) / 2;
  context.drawImage(video, left, top, side, side, 0, 0, size, size);
  return decodeQr(context.getImageData(0, 0, size, size));
}

export function QrScanScreen({
  onLink,
  onClose,
  onPasteInstead,
}: {
  onLink: (link: string) => void;
  onClose: () => void;
  onPasteInstead: () => void;
}) {
  const [state, setState] = useState<ScanState>("starting");
  const videoRef = useRef<HTMLVideoElement>(null);
  const scannerRef = useRef<QrScanner<MediaStream> | null>(null);
  const onLinkRef = useRef(onLink);
  onLinkRef.current = onLink;
  useBackHandler(true, onClose);

  useEffect(() => {
    const canvas = document.createElement("canvas");
    const scanner: QrScanner<MediaStream> = createQrScanner({
      openCamera,
      readFrame: async () => (videoRef.current ? readQr(videoRef.current, canvas) : null),
      asPairingLink: extractPairingOfferUri,
      onLink: (link) => onLinkRef.current(link),
      onChange(next) {
        setState(next);
        const video = videoRef.current;
        if (next !== "scanning" || !video) return;
        video.srcObject = scanner.camera();
        void video.play().catch(() => undefined);
      },
    });
    scannerRef.current = scanner;
    void scanner.start();
    const timer = window.setInterval(() => void scanner.tick(), SCAN_EVERY_MS);
    // The camera is let go while the app is away, and asked for again on return.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") scanner.stop();
      else void scanner.start();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      scanner.stop();
    };
  }, []);

  const tryAgain = () => {
    if (state === "wrong-code") scannerRef.current?.retry();
    else void scannerRef.current?.start();
  };
  const problem = PROBLEMS[state];

  return createPortal(
    <div className="gm-scan" role="dialog" aria-modal="true" aria-label="Scan QR code">
      <video ref={videoRef} className="gm-scan-video" muted playsInline />
      <div className="gm-scan-head">
        <strong>Scan QR code</strong>
        <button type="button" className="gm-scan-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="gm-scan-guide" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </div>
      <div className="gm-scan-foot">
        {problem ? (
          <>
            <p role="alert">{problem}</p>
            <button type="button" className="gm-primary-btn" onClick={tryAgain}>
              Try again
            </button>
          </>
        ) : (
          <p role="status">
            {state === "starting" ? "Starting the camera…" : "Point at the QR code on your Mac"}
            <small>Settings → Remote access</small>
          </p>
        )}
        <button type="button" className="gm-ghost-btn" onClick={onPasteInstead}>
          Paste a link instead
        </button>
      </div>
    </div>,
    document.body,
  );
}
