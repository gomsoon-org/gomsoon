import QRCode from "qrcode";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { prepareZXingModule } from "zxing-wasm/reader";
import { createQrScanner, decodeQr, type CameraStream } from "./qr-scan";

const LINK = "gomsoon://pair#offer=abc";

// The app serves the decoder's WebAssembly from its own files; here it is read from the package.
const wasm = readFileSync(createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"));
prepareZXingModule({ overrides: { wasmBinary: new Uint8Array(wasm).buffer } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function setup({
  frames = [] as Array<string | null>,
  openError,
  readFrame,
}: { frames?: Array<string | null>; openError?: string; readFrame?: () => Promise<string | null> } = {}) {
  const stop = vi.fn();
  const camera: CameraStream = { getTracks: () => [{ stop }] };
  const openCamera = vi.fn(async () => {
    if (openError) throw Object.assign(new Error(openError), { name: openError });
    return camera;
  });
  const onLink = vi.fn();
  const scanner = createQrScanner({
    openCamera,
    readFrame: readFrame ?? (async () => frames.shift() ?? null),
    asPairingLink: (text) => (text.startsWith("gomsoon://pair#offer=") ? text : null),
    onLink,
  });
  return { scanner, openCamera, onLink, stop, camera };
}

describe("createQrScanner", () => {
  it("scans until it reads a pairing link, then releases the camera", async () => {
    const { scanner, onLink, stop } = setup({ frames: [null, LINK, LINK] });

    await scanner.start();
    await scanner.tick();
    expect(scanner.state()).toBe("scanning");
    await scanner.tick();
    await scanner.tick();

    expect(onLink).toHaveBeenCalledExactlyOnceWith(LINK);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("pauses on a code that is not a pairing link, until asked to try again", async () => {
    const { scanner, onLink } = setup({ frames: ["https://example.com", LINK] });
    await scanner.start();

    await scanner.tick();
    await scanner.tick();
    expect(scanner.state()).toBe("wrong-code");
    expect(onLink).not.toHaveBeenCalled();

    scanner.retry();
    await scanner.tick();
    expect(onLink).toHaveBeenCalledExactlyOnceWith(LINK);
  });

  it("tells a refused permission apart from a camera that will not open", async () => {
    const denied = setup({ openError: "NotAllowedError" });
    const missing = setup({ openError: "NotFoundError" });

    await denied.scanner.start();
    await missing.scanner.start();

    expect(denied.scanner.state()).toBe("denied");
    expect(missing.scanner.state()).toBe("unavailable");
  });

  it("can be started again after the permission was given", async () => {
    const { scanner, openCamera } = setup();
    openCamera.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "NotAllowedError" }));

    await scanner.start();
    await scanner.start();

    expect(scanner.state()).toBe("scanning");
  });

  it("reads one picture at a time", async () => {
    const reading = deferred<string | null>();
    const readFrame = vi.fn(() => reading.promise);
    const { scanner } = setup({ readFrame });
    await scanner.start();

    const first = scanner.tick();
    await scanner.tick();
    expect(readFrame).toHaveBeenCalledOnce();

    reading.resolve(null);
    await first;
    await scanner.tick();
    expect(readFrame).toHaveBeenCalledTimes(2);
  });

  it("ignores a code that was still being read when the screen was closed", async () => {
    const reading = deferred<string | null>();
    const { scanner, onLink } = setup({ readFrame: () => reading.promise });
    await scanner.start();

    const tick = scanner.tick();
    scanner.stop();
    reading.resolve(LINK);
    await tick;

    expect(onLink).not.toHaveBeenCalled();
  });

  it("lets the camera go and says so when pictures cannot be read at all", async () => {
    const { scanner, stop } = setup({ readFrame: () => Promise.reject(new Error("decoder did not load")) });
    await scanner.start();

    await scanner.tick();

    expect(scanner.state()).toBe("unreadable");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("releases a camera that opens after the screen was closed", async () => {
    const { scanner, stop } = setup();

    const starting = scanner.start();
    scanner.stop();
    await starting;

    expect(stop).toHaveBeenCalledOnce();
  });
});

/** Draws the pairing code as a camera sees it: `bend` is how far the lens curves the picture. */
function picture(text: string, size: number, bend: number) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const cells = modules.size + 8;
  const half = size / 2;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x - half) / half;
      const ny = (y - half) / half;
      const stretch = 1 + bend * (nx * nx + ny * ny);
      const column = Math.floor(((nx * stretch + 1) / 2) * cells) - 4;
      const row = Math.floor(((ny * stretch + 1) / 2) * cells) - 4;
      const inside = column >= 0 && row >= 0 && column < modules.size && row < modules.size;
      if (inside && modules.get(row, column)) pixels.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
  }
  return { data: pixels, width: size, height: size };
}

describe("decodeQr", () => {
  const text = `gomsoon://pair#offer=${"A1b2C3d4".repeat(51)}`;

  it("reads the QR code the Mac draws for a full-length pairing link", async () => {
    expect(await decodeQr(picture(text, 1000, 0))).toBe(text);
  });

  it("reads it through a phone lens, which bends the picture a little", async () => {
    expect(await decodeQr(picture(text, 1000, 0.03))).toBe(text);
  });

  it("answers null for a picture without a code", async () => {
    expect(await decodeQr({ data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 })).toBeNull();
  });
});
