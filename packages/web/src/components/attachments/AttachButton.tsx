import { useEffect, useRef, useState } from "react";
import { isNativeMobileRuntime } from "../../api";
import { useBackHandler } from "../../lib/back-stack";
import "./attachments.css";

/** A file picker on the desktop; on the phone a menu for photos, the camera, and files. */
export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const photos = useRef<HTMLInputElement | null>(null);
  const camera = useRef<HTMLInputElement | null>(null);
  const files = useRef<HTMLInputElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useBackHandler(menuOpen, () => setMenuOpen(false));

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      button.current?.focus();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [menuOpen]);

  const picked = (input: HTMLInputElement) => {
    const chosen = Array.from(input.files ?? []);
    // Cleared so that picking the same file again still counts as a change.
    input.value = "";
    if (chosen.length) onFiles(chosen);
  };
  const choose = (input: HTMLInputElement | null) => {
    setMenuOpen(false);
    input?.click();
  };

  return (
    <span className="att-add-wrap">
      <button
        ref={button}
        type="button"
        className="att-add"
        aria-label="Attach files"
        aria-expanded={menuOpen}
        onClick={() => {
          if (isNativeMobileRuntime()) setMenuOpen((open) => !open);
          else files.current?.click();
        }}
      >
        +
      </button>
      {menuOpen && (
        <>
          <button
            type="button"
            className="att-backdrop"
            aria-label="Close menu"
            onClick={() => setMenuOpen(false)}
          />
          <span className="att-menu">
            <button type="button" onClick={() => choose(photos.current)}>
              Photos
            </button>
            <button type="button" onClick={() => choose(camera.current)}>
              Camera
            </button>
            <button type="button" onClick={() => choose(files.current)}>
              Files
            </button>
          </span>
        </>
      )}
      <input ref={photos} type="file" accept="image/*" multiple hidden onChange={(e) => picked(e.target)} />
      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => picked(e.target)} />
      <input ref={files} type="file" multiple hidden onChange={(e) => picked(e.target)} />
    </span>
  );
}
