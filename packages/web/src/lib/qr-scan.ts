import { readBarcodes } from "zxing-wasm/reader";

export type ScanState =
  | "starting"
  | "scanning"
  /** A code was read that is not a pairing link. Scanning waits, so it is not read over and over. */
  | "wrong-code"
  | "denied"
  | "unavailable"
  /** The camera works but its pictures cannot be read on this device. */
  | "unreadable";

/** The part of a MediaStream the scanner needs. */
export interface CameraStream {
  getTracks(): Array<{ stop(): void }>;
}

export interface QrScannerDeps<Camera extends CameraStream> {
  openCamera(): Promise<Camera>;
  /** The text of a QR code in the camera's current picture, if it shows one. */
  readFrame(): Promise<string | null>;
  asPairingLink(text: string): string | null;
  onLink(link: string): void;
  onChange?(state: ScanState): void;
}

export interface QrScanner<Camera extends CameraStream> {
  state(): ScanState;
  camera(): Camera | null;
  start(): Promise<void>;
  /** Looks at one picture. The screen calls this a few times a second. */
  tick(): Promise<void>;
  retry(): void;
  stop(): void;
}

export function createQrScanner<Camera extends CameraStream>(deps: QrScannerDeps<Camera>): QrScanner<Camera> {
  let state: ScanState = "starting";
  let camera: Camera | null = null;
  // Raised by every start and stop, so a camera that arrives late knows it is no longer wanted.
  let session = 0;
  let reading = false;

  const setState = (next: ScanState) => {
    if (next === state) return;
    state = next;
    deps.onChange?.(state);
  };
  const release = () => {
    for (const track of camera?.getTracks() ?? []) track.stop();
    camera = null;
  };

  return {
    state: () => state,
    camera: () => camera,
    async start() {
      const mine = ++session;
      release();
      setState("starting");
      try {
        const opened = await deps.openCamera();
        if (mine !== session) {
          for (const track of opened.getTracks()) track.stop();
          return;
        }
        camera = opened;
        setState("scanning");
      } catch (error) {
        if (mine !== session) return;
        setState((error as { name?: unknown }).name === "NotAllowedError" ? "denied" : "unavailable");
      }
    },
    async tick() {
      if (reading || state !== "scanning" || !camera) return;
      const mine = session;
      let text: string | null;
      reading = true;
      try {
        text = await deps.readFrame();
      } catch {
        if (mine !== session) return;
        session += 1;
        release();
        setState("unreadable");
        return;
      } finally {
        reading = false;
      }
      if (text === null || mine !== session) return;
      const link = deps.asPairingLink(text);
      if (link === null) {
        setState("wrong-code");
        return;
      }
      session += 1;
      release();
      deps.onLink(link);
    },
    retry() {
      if (state === "wrong-code") setState("scanning");
    },
    stop() {
      session += 1;
      release();
    },
  };
}

export async function decodeQr(image: { data: Uint8ClampedArray; width: number; height: number }): Promise<string | null> {
  // ZXing, because a full pairing link makes a dense code that a lighter reader misses through a phone lens.
  const [found] = await readBarcodes(image as ImageData, { formats: ["QRCode"], maxNumberOfSymbols: 1 });
  return found?.text || null;
}
