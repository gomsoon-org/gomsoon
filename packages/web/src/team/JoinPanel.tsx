import { useEffect, useRef, useState } from "react";
import { call, issue, teamBridge, useAction, type Entry } from "./client";

export function Code({ code }: { code: string }) {
  return /^\d{6}$/.test(code) ? (
    <strong className="team-code gm-mono">
      {code.slice(0, 3)} {code.slice(3)}
    </strong>
  ) : null;
}

export function JoinPanel({
  link,
  close,
  joined,
  waiting,
}: {
  link: string | null;
  close: () => void;
  joined: (share: string) => void;
  waiting?: string;
}) {
  const [name, setName] = useState("");
  const [agree, setAgree] = useState(false);
  const [code, setCode] = useState(waiting);
  const { run, busy, error } = useAction();
  const pending = useRef(false);
  const asking = busy || !!code;

  useEffect(() => {
    const off = teamBridge()?.onUpdate((u) => {
      if (pending.current && u.type === "status" && u.share === null && u.state === "waiting") setCode(u.code);
    });
    return () => {
      off?.();
      if (pending.current)
        void call("cancelJoin", { link }).catch(() => {
          /* The desktop may already be closed. */
        });
    };
  }, [link]);

  if (!link) return <p role="alert">This link is unreadable. Ask for a new invitation.</p>;
  return (
    <>
      <p>The owner will check your number before you can see the project.</p>
      <label>
        Your name
        <input value={name} maxLength={80} disabled={asking} onChange={(e) => setName(e.target.value)} />
      </label>
      <small>Visible to everyone in this workspace</small>
      {asking ? (
        <div className="team-row" role="status">
          {code ? (
            <>
              <b>Confirmation number</b>
              <p>Read this number to the owner outside Gomsoon.</p>
              <Code code={code} />
              Waiting for the owner. Cancelling closes this connection. The owner may still see your request.
            </>
          ) : (
            "Connecting directly to the host…"
          )}
        </div>
      ) : (
        <>
          <p>
            This one-time invitation lasts 24 hours. Everyone can read past and future chats, attachments and
            command output, and download shared files. These may contain sensitive information. Shared tasks run on
            Linux only.
          </p>
          <label>
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />I understand what
            the team can see.
          </label>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="ws-btn" onClick={close}>
          {asking ? "Cancel request" : "Cancel"}
        </button>
        {!asking && (
          <button
            className="ws-btn primary"
            disabled={!agree || !name.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)}
            onClick={() =>
              run(async (current) => {
                pending.current = true;
                try {
                  const result = await call<{ share: string }>("join", { link, name: name.trim() });
                  if (current()) joined(result.share);
                } finally {
                  pending.current = false;
                  setCode(undefined);
                }
              })
            }
          >
            {error ? "Try again" : "Request access"}
          </button>
        )}
      </footer>
    </>
  );
}

export function Connection({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const { share, connected, leaving, reason } = entry;
  const { run, busy, error } = useAction();
  const action = (op: string) =>
    run(async () => {
      await call(op, { share });
      refresh();
    });
  return (
    <>
      {entry.unsaved && !leaving && (
        <p className="team-warning" role="status">
          Temporary access. This Mac couldn’t save your membership. You may need to join again after a restart.
        </p>
      )}
      {leaving ? (
        <p role="status">Access is closed here. The host has not confirmed your departure.</p>
      ) : connected ? (
        <p>Connected directly. Shared tasks run on Linux only.</p>
      ) : (
        <>
          <p>Gomsoon can’t connect directly to the host Mac. New tasks are paused.</p>
          <div className="team-row">
            <b>Check the host</b>
            <small>The owner’s Mac must be awake with Gomsoon running.</small>
          </div>
          <div className="team-row">
            <b>Check your network</b>
            <small>Both Macs need a direct connection. Phone pairing stays separate.</small>
          </div>
        </>
      )}
      {reason && !leaving && <p role="status">{issue(reason)}</p>}
      <div className="team-actions">
        {!connected && (
          <button disabled={busy} className="ws-btn primary" onClick={() => action("connect")}>
            {leaving ? "Retry leave" : "Try again"}
          </button>
        )}
        {!leaving && (
          <button
            disabled={busy}
            className="ws-btn danger"
            onClick={() => {
              if (
                window.confirm(
                  "Leave this project? The host will process this when reachable."
                )
              )
                void action("leave");
            }}
          >
            Leave project
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
