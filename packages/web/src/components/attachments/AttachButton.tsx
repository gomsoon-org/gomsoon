import { useEffect, useRef, useState } from "react";
import { isNativeMobileRuntime } from "../../api";
import { useBackHandler } from "../../lib/back-stack";
import { PluginSourceDialog, usePluginSources, type SourceRef } from "../../plugins/app/surfaces";
import "./attachments.css";

/**
 * A file picker on the desktop; a menu on the phone, for photos, the camera and files, and anywhere
 * once a plugin has something to attach.
 */
export function AttachButton({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [picking, setPicking] = useState<SourceRef | null>(null);
  const sources = usePluginSources();
  const native = isNativeMobileRuntime();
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
          if (native || sources.length > 0) setMenuOpen((open) => !open);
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
            {native && (
              <>
                <button type="button" onClick={() => choose(photos.current)}>
                  Photos
                </button>
                <button type="button" onClick={() => choose(camera.current)}>
                  Camera
                </button>
              </>
            )}
            <button type="button" onClick={() => choose(files.current)}>
              Files
            </button>
            {sources.map((entry) => (
              <button
                key={entry.key}
                type="button"
                onClick={() => {
                  // The menu's button goes away, so the dialog gives the focus back to this one.
                  button.current?.focus();
                  setMenuOpen(false);
                  setPicking(entry);
                }}
              >
                {entry.source.title}…
              </button>
            ))}
          </span>
        </>
      )}
      {/* Closed with its plugin: a source that is gone can give nothing. */}
      {picking && sources.some((entry) => entry.source === picking.source) && (
        <PluginSourceDialog picking={picking} onPick={(file) => onFiles([file])} onClose={() => setPicking(null)} />
      )}
      <input ref={photos} type="file" accept="image/*" multiple hidden onChange={(e) => picked(e.target)} />
      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => picked(e.target)} />
      <input ref={files} type="file" multiple hidden onChange={(e) => picked(e.target)} />
    </span>
  );
}
