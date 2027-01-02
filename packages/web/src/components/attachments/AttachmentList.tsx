import type { ReactNode } from "react";
import { formatSize } from "./summary";
import { DraftPhoto } from "./DraftPhoto";
import "./attachments.css";

/** Rows shown before "Show more". */
export const VISIBLE_ROWS = 4;

export function Thumb({ name, preview }: { name: string; preview?: string | null }) {
  const extension = /\.([^.]{1,4})$/.exec(name)?.[1] ?? "file";
  return (
    <span className="att-thumb" aria-hidden="true">
      {preview ? <img src={`data:image/jpeg;base64,${preview}`} alt="" /> : extension.toUpperCase()}
    </span>
  );
}

export interface AttachmentRow {
  id: string;
  name: string;
  size: number;
  image?: File | undefined;
  loadImage?: ((signal: AbortSignal) => Promise<Blob>) | undefined;
  preview?: string | null;
  /** Shown in place of the size, and keeps the row visible while the list is short. */
  state?: { label: ReactNode; failed?: boolean };
}

/** The file list shared by the composer and sent messages. */
export function AttachmentList({
  rows,
  showAll,
  onShowAllChange,
  onRemove,
  removeDisabled = false,
}: {
  rows: readonly AttachmentRow[];
  showAll: boolean;
  onShowAllChange: (showAll: boolean) => void;
  onRemove?: (id: string) => void;
  removeDisabled?: boolean;
}) {
  const visible = showAll
    ? rows
    : rows.filter((row, index) => index < VISIBLE_ROWS || row.state?.failed);
  const hidden = rows.length - visible.length;
  return (
    <ul className="att-list">
      {visible.map((row, index) => {
        const label = (
          <>
            <Thumb name={row.name} preview={row.preview} />
            <span className="att-name gm-mono">{row.name}</span>
          </>
        );
        return (
          <li key={row.id} className="att-row">
            {row.image || row.loadImage ? (
              <DraftPhoto
                source={row.image ?? row.loadImage!}
                name={row.name}
                position={index + 1}
                backLabel={row.image ? "Back to draft" : "Back to chat"}
              >
                {label}
              </DraftPhoto>
            ) : (
              label
            )}
            <span className={`att-size${row.state?.failed ? " failed" : ""}`}>
              {row.state?.label ?? formatSize(row.size)}
            </span>
            {onRemove && (
              <button
                type="button"
                className="att-remove"
                aria-label={`Remove ${row.name}`}
                disabled={removeDisabled}
                onClick={(e) => {
                  // Keyboard focus moves to the neighbouring row instead of falling to the page.
                  const li = e.currentTarget.closest("li");
                  const next = (
                    li?.nextElementSibling ?? li?.previousElementSibling
                  )?.querySelector<HTMLButtonElement>(".att-remove");
                  onRemove(row.id);
                  requestAnimationFrame(() => next?.focus());
                }}
              >
                ×
              </button>
            )}
          </li>
        );
      })}
      {(hidden > 0 || (showAll && rows.length > VISIBLE_ROWS)) && (
        <li className="att-more">
          <button type="button" aria-expanded={showAll} onClick={() => onShowAllChange(!showAll)}>
            {showAll ? "Show less" : `Show ${hidden} more`}
          </button>
        </li>
      )}
    </ul>
  );
}
