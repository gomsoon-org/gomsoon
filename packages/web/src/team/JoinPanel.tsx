import { useEffect, useRef, useState } from "react";
import type { TeamRequest, TeamResponse } from "@gomsoon/protocol";
import { call, issue, request, teamBridge, useAction, type Body, type Entry } from "./client";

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
        <p role="status">Access is closed here. The host has not confirmed your departure or sign-out.</p>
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
                  "Leave this project and end your sign-ins? The host will process this when reachable."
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

export async function signInAction(owner: boolean, message: TeamRequest) {
  if (owner && message.action === "login") {
    await call("owner.send", { share: message.share, message });
    return;
  }
  const { share, request, action, body } = message;
  return owner
    ? (await call<TeamResponse[]>("owner.request", { message }))[0]
    : await call<TeamResponse>("request", { share, request, action, body });
}

/** Both sides receive the final sign-in result as a private live message. */
export function Account({
  share,
  owner,
  limits = [],
  onSignOut,
}: {
  share: string;
  owner: boolean;
  limits?: Body<"limit">[];
  onSignOut?: () => void;
}) {
  const [login, setLogin] = useState<Body<"login">>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const id = useRef("");
  useEffect(
    () =>
      teamBridge()?.onUpdate((update) => {
        if (update.type !== (owner ? "owner" : "message") || update.share !== share) return;
        const m = update.message;
        if (!("request" in m) || m.request !== id.current || "seq" in m || m.share !== share) return;
        if (m.type === "login" && m.body.provider === "codex") {
          setLogin(m.body);
          setPending(false);
        }
        if (m.type === "error") {
          setError(issue(m.body.code));
          setPending(false);
        }
      }),
    [share, owner]
  );
  async function send(action: "login" | "logout" | "consent") {
    setError("");
    setPending(true);
    try {
      const message = request(
        share,
        action,
        action === "consent" ? { to: "host_trust", notice: 1, provider: "codex" } : { provider: "codex" }
      );
      id.current = message.request;
      const result = await signInAction(owner, message);
      if (owner && action === "login") return;
      if (!result || result.share !== share || result.request !== message.request) throw new Error("invalid");
      if (id.current !== message.request) return;
      if (result?.type === "error") throw new Error(result.body.code);
      if (result?.type === "accepted" && action === "consent") return void send("login");
      if (result?.type !== "login") throw new Error("invalid");
      if (result.body.state === "signed_out") onSignOut?.();
      setLogin((previous) =>
        result.body.state === "pending" && previous?.state === "ready" ? previous : result.body
      );
      setPending(false);
    } catch (e) {
      setPending(false);
      setError(issue(e));
    }
  }

  return (
    <>
      <p>Use your own account. The host Mac keeps each sign-in in memory in a separate 1 GiB virtual machine.</p>
      <div className="team-row">
        <b>Codex</b>
        <small>Other providers are unavailable for shared tasks.</small>
      </div>
      <div className="team-row">
        <b>Isolated Linux workspace</b>
        <small>macOS tools are unavailable. You can read without signing in.</small>
      </div>
      <p>
        The host computer’s administrator can access this sign-in. Continue only if you trust them. You will need
        to sign in again after the host restarts.
      </p>
      <div role="status">
        {limits.map((limit) => (
          <p key={limit.run}>
            {limit.provider} usage limit reached. Reset time{" "}
            {limit.resumeAt ? new Date(limit.resumeAt).toLocaleString() : "unknown"}. Retry the task after reset or
            cancel it.
          </p>
        ))}
        {pending && "Waiting for the host…"}
        {login?.state === "pending" && (
          <>
            <p>Open this address in your browser and enter the code.</p>
            {login.verificationUrl.startsWith("https://auth.openai.com/") ? (
              <>
                <a target="_blank" rel="noreferrer" href={login.verificationUrl}>
                  {login.verificationUrl}
                </a>
                <strong className="team-code">{login.userCode}</strong>
              </>
            ) : (
              <p role="alert">Unrecognized sign-in page. Sign out and try again.</p>
            )}
          </>
        )}
        {login?.state === "unavailable" && "Sign-in unavailable. Try again later."}
        {login?.state === "ready" && "Signed in"}
        {login?.state === "signed_out" && "Signed out"}
        {login?.state === "consent_required" &&
          login.notice !== 1 &&
          "Update Gomsoon to review the current sign-in notice."}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button
          className="ws-btn"
          disabled={pending}
          onClick={() => {
            if (window.confirm("Stop your provider tasks and sign out on the host?")) void send("logout");
          }}
        >
          Sign out
        </button>
        {login?.state === "consent_required" ? (
          <button
            disabled={pending || login.notice !== 1}
            className="ws-btn primary"
            onClick={() => send("consent")}
          >
            I trust this host
          </button>
        ) : (
          login?.state !== "ready" &&
          login?.state !== "pending" && (
            <button disabled={pending} className="ws-btn primary" onClick={() => send("login")}>
              Sign in to Codex
            </button>
          )
        )}
      </footer>
    </>
  );
}
