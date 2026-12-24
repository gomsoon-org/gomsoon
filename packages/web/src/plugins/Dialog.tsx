import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useBackHandler } from "../lib/back-stack";

/** A modal that closes on Escape and gives the focus back where it was. */
export function Dialog(props: {
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useBackHandler(true, props.onClose);
  // Closed before it leaves the page, so that the browser restores the focus.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="gm-dialog plg-dialog"
      aria-labelledby={props.labelledBy}
      aria-describedby={props.describedBy}
      // A browser closes a dialog by itself when Escape is pressed again after a refused one.
      onClose={() => {
        const dialog = ref.current;
        if (dialog?.isConnected && !dialog.open) dialog.showModal();
      }}
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      {props.children}
    </dialog>
  );
}
