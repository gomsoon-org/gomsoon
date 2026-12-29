import { useEffect, useRef, useState } from "react";
import type { ComposerItem } from "../../attachments/drafts";
import { AttachmentList, Thumb, type AttachmentRow } from "./AttachmentList";
import { isTooLarge, summaryText } from "./summary";

const VISIBLE_STACK = 4;

function rowState(item: ComposerItem, onRetry: (id: string) => void): AttachmentRow["state"] {
  if (item.status === "done") return undefined;
  if (item.status === "waiting") return { label: "Waiting" };
  if (item.status === "uploading") return { label: `${Math.round(item.progress * 100)}%` };
  if (isTooLarge(item)) return { label: `${item.error} · Remove to send`, failed: true };
  return {
    failed: true,
    label: (
      <>
        <span className="att-reason" title={item.error}>
          {item.error || "Failed"}
        </span>
        <button type="button" className="att-retry" onClick={() => onRetry(item.id)}>
          Retry
        </button>
      </>
    ),
  };
}

/** What a screen reader hears: start, failure and the end of uploads, not every percent. */
function announcement(items: readonly ComposerItem[]): string {
  const failed = items.filter((item) => item.status === "failed").length;
  if (failed) return `${failed} of ${items.length} attachments failed`;
  const pending = items.filter((item) => item.status !== "done").length;
  if (pending) return `Uploading ${pending} of ${items.length} attachments`;
  return `${items.length} attachments ready`;
}

/** One summary row above the input; opening it shows the file list. */
export function ComposerAttachments({
  items,
  originalImage,
  open,
  onOpenChange,
  onRemove,
  onRetry,
  removeDisabled = false,
}: {
  items: readonly ComposerItem[];
  originalImage?: (id: string) => File | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  /** Set while a message with these files is being sent. */
  removeDisabled?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const collapseRef = useRef<HTMLButtonElement | null>(null);
  const focusOnOpen = useRef(false);
  useEffect(() => {
    if (open && focusOnOpen.current) collapseRef.current?.focus();
    focusOnOpen.current = false;
  }, [open]);
  if (items.length === 0) return null;
  const failed = items.filter((item) => item.status === "failed");
  const retryable = failed.filter((item) => !isTooLarge(item));
  const status = summaryText(items);
  const live = (
    <span className="att-live" role="status">
      {announcement(items)}
    </span>
  );

  if (!open) {
    // Failed files come first, so the stack shows which ones need attention.
    const stack = [...failed, ...items.filter((item) => item.status !== "failed")];
    return (
      <>
        {live}
        <button
          type="button"
          className={`att-summary${failed.length ? " failed" : ""}`}
          aria-expanded={false}
          onClick={() => {
            // Closing the phone keyboard leaves room for the whole list.
            (document.activeElement as HTMLElement | null)?.blur();
            setShowAll(false);
            focusOnOpen.current = true;
            onOpenChange(true);
          }}
        >
          <span className="att-stack">
            {stack.slice(0, VISIBLE_STACK).map((item) => (
              <Thumb key={item.id} name={item.name} preview={item.preview} />
            ))}
          </span>
          <span className="att-summary-text">
            {status}
            {retryable.length ? " · Show failed" : failed.length ? " · Remove to send" : ""}
          </span>
          <span className="att-chevron" aria-hidden="true">
            ▴
          </span>
        </button>
      </>
    );
  }

  return (
    <>
      {live}
      <div className="att-head">
        <button
          ref={collapseRef}
          type="button"
          className="att-collapse"
          aria-expanded={true}
          onClick={() => onOpenChange(false)}
        >
          <span className={`att-head-status${failed.length ? " failed" : ""}`}>{status}</span>
          <span className="att-head-action">Collapse ▾</span>
        </button>
        {retryable.length > 1 && (
          <button
            type="button"
            className="att-retry-all"
            onClick={() => {
              for (const item of retryable) onRetry(item.id);
            }}
          >
            Retry all
          </button>
        )}
      </div>
      <AttachmentList
        rows={items.map((item) => ({
          ...item,
          image: originalImage?.(item.id),
          state: rowState(item, onRetry),
        }))}
        showAll={showAll}
        onShowAllChange={setShowAll}
        onRemove={onRemove}
        removeDisabled={removeDisabled}
      />
    </>
  );
}
