import type { AccountSwitchedNotice } from "@gomsoon/protocol";
import { describeAccountSwitch } from "../accounts/chat-account-view";
import "../accounts/chat-accounts.css";

export function AccountSwitchNotice({ notice }: { notice: AccountSwitchedNotice }) {
  return (
    <div className="ca-switch" role="note">
      <p>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M2.5 5.5h10m-3-3 3 3-3 3M13.5 11h-10m2.5-2.5L3.5 11 6 13.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        Switched from <strong>{notice.fromAccountLabel}</strong> to{" "}
        <strong>{notice.toAccountLabel}</strong>: {describeAccountSwitch(notice)}
      </p>
    </div>
  );
}
