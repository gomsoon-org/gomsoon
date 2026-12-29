import { Capacitor } from "@capacitor/core";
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
      {Capacitor.getPlatform() === "ios" ? (
        <>
          <h2 id="gm-offer-title">Get private alerts</h2>
          <div className="gm-alert-preview">
            <img alt="" src="/alert-icon.png" width="40" height="40" />
            <div><strong>Review needed</strong><br />Tap to open Gomsoon.</div>
            <small>now</small>
          </div>
          <p id="gm-offer-text">
            Requests from {offer} stay private. The lock screen hides chat and command details.
          </p>
        </>
      ) : (
        <>
          <p className="gm-offer-host">Paired with {offer}</p>
          <h2 id="gm-offer-title">Know when an agent needs you</h2>
          <p id="gm-offer-text">
            This phone can tell you when an agent waits for permission or fails, even while Gomsoon is
            closed.
          </p>
        </>
      )}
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
