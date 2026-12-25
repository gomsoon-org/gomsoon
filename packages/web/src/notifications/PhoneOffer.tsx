/** Asks once after pairing whether this phone should notify, over whatever is on screen. */
import { useEffect, useRef } from "react";
import { useBackHandler } from "../lib/back-stack";
import type { PhoneNotifications } from "./phone";
import { usePhoneNotifications } from "./this-phone";

export function PhoneOffer({ phone }: { phone: PhoneNotifications }) {
  const { offer, busy, error } = usePhoneNotifications(phone);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = offer !== null;

  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  useBackHandler(open, () => {
    if (!busy) phone.declineOffer();
  });

  return (
    <dialog
      ref={dialog}
      className="gm-offer"
      aria-labelledby="gm-offer-title"
      aria-describedby="gm-offer-text"
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) phone.declineOffer();
      }}
    >
      <p className="gm-offer-host">Paired with {offer}</p>
      <h2 id="gm-offer-title">Know when an agent needs you</h2>
      <p id="gm-offer-text">
        This phone can tell you when an agent waits for permission or fails, even while Gomsoon is
        closed.
      </p>
      {error && (
        <div className="gm-banner error" role="alert">
          <span>{error}</span>
        </div>
      )}
      <button
        type="button"
        className="gm-primary-btn"
        disabled={busy}
        onClick={() => void phone.turnOn()}
      >
        {busy ? "Turning on…" : "Turn on notifications"}
      </button>
      <button type="button" className="gm-ghost-btn" disabled={busy} onClick={phone.declineOffer}>
        Not now
      </button>
    </dialog>
  );
}
