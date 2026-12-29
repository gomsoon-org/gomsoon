import { useEffect, useCallback, useState } from "react";
import type { TeamApprovalTarget, TeamEvent } from "@gomsoon/protocol";
import { Code } from "./JoinPanel";
import {
  call,
  ownerIssue,
  owner,
  prepare,
  request,
  sendTeam,
  aiAccess,
  useAction,
  type Body,
  type Invite,
  type Preview,
} from "./client";

type State = Extract<TeamEvent, { type: "state" }>["body"];
type Member = Extract<State, { of: "member" }>;

export function roster(events: TeamEvent[]) {
  const people = new Map<string, Member>();
  for (const e of events) {
    if (e.type !== "state" || e.body.of !== "member") continue;
    if (e.body.state === "joined") people.set(e.body.member, e.body);
    else people.delete(e.body.member);
  }
  return [...people.values()];
}

export function Claim({
  focus,
  claim,
  decide,
  busy,
}: {
  focus?: (row: HTMLDivElement | null) => void;
  claim: Body<"claimant">;
  decide: (approve: boolean) => void;
  busy?: boolean;
}) {
  const [verified, setVerified] = useState(false);
  return (
    <div className="team-row" ref={focus}>
      <b>
        <bdi>{claim.name}</bdi>
      </b>
      <small>Waiting for approval</small>
      <Code code={claim.code} />
      <label>
        <input type="checkbox" checked={verified} onChange={(e) => setVerified(e.target.checked)} />I checked this
        number with <bdi>{claim.name}</bdi> separately.
      </label>
      <div className="team-actions">
        <button className="ws-btn danger" disabled={busy} onClick={() => decide(false)}>
          Reject
        </button>
        <button
          className="ws-btn primary"
          disabled={busy || !verified || !/^\d{6}$/.test(claim.code)}
          onClick={() => decide(true)}
        >
          Approve <bdi>{claim.name}</bdi>
        </button>
      </div>
    </div>
  );
}

export function Destination({
  focus,
  origin,
  requester,
  run,
  purpose,
  busy,
  decide,
}: {
  focus?: (row: HTMLDivElement | null) => void;
  origin: string;
  requester: string;
  run: string;
  purpose: string;
  busy?: boolean;
  decide: (allow: boolean) => void;
}) {
  return (
    <div className="team-row" ref={focus}>
      <b>{origin}</b>
      <small>
        Requested by {requester} · Run {run}
      </small>
      <div className="team-actions">
        <button className="ws-btn danger" disabled={busy} onClick={() => decide(false)}>
          Deny destination
        </button>
        <button className="ws-btn" disabled={busy || !purpose.trim()} onClick={() => decide(true)}>
          Allow destination
        </button>
      </div>
    </div>
  );
}

async function loadAccess(share: string) {
  const events: TeamEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await sendTeam(request(share, "history", { of: "events", after, limit: 500 }));
    for (const e of page) {
      if (e.seq <= after) throw new Error("stale");
      after = e.seq;
      if (e.type === "state" || e.type === "file") events.push(e);
    }
    if (page.length < 500) break;
  }
  const held = new Map<string, string>();
  for (const e of events) {
    if (e.type === "file" && "change" in e.body) {
      if (e.body.state === "held") held.set(e.body.change, e.body.reason.replaceAll("_", " "));
      else held.delete(e.body.change);
    }
  }
  const trees = new Map<string, string>();
  const grants = new Map<string, { tree: string; path: string }>();
  for (const e of events) {
    const b = e.body;
    if ("of" in b && b.of === "tree") {
      if (b.state === "active") trees.set(b.tree, b.name);
      else trees.delete(b.tree);
    }
    if ("of" in b && b.of === "access") {
      const key = JSON.stringify([b.tree, b.path]);
      if (b.shared) grants.set(key, { tree: b.tree, path: b.path });
      else grants.delete(key);
    }
  }
  const destinations = await call<{ policy: number; allowed: string[] }>("owner.destinations", { share });
  return { held, people: roster(events), trees, grants, ...destinations };
}

export function MemberPanel({
  approval,
  share,
  claims,
  origins,
  preview,
  invites,
  setInvites,
  refresh,
  manageAccess,
  ended,
  resolveOrigin,
}: {
  share: string;
  approval?: TeamApprovalTarget;
  claims: Body<"claimant">[];
  origins: Body<"origin">[];
  preview?: Preview;
  invites: Invite[];
  setInvites: (items: Invite[]) => void;
  refresh: () => void;
  manageAccess: (person: Person) => void;
  ended: () => void;
  resolveOrigin: (origin: string) => void;
}) {
  const focusRequest = useCallback((row: HTMLDivElement | null) => {
    if (!row || !approval) return;
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [approval]);
  const [access, setAccess] = useState<Awaited<ReturnType<typeof loadAccess>>>();
  const [revision, setRevision] = useState(0);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [purpose, setPurpose] = useState("");
  const [tree, setTree] = useState("");
  const [path, setPath] = useState("");
  const { run, busy, error } = useAction(ownerIssue);

  useEffect(() => {
    let live = true;
    setFailure("");
    loadAccess(share).then(
      (value) => {
        if (live) setAccess(value);
      },
      (e) => {
        if (live) setFailure(ownerIssue(e));
      }
    );
    return () => {
      live = false;
    };
  }, [share, revision]);

  function reload() {
    setAccess(undefined);
    setRevision((v) => v + 1);
    refresh();
  }
  function change(work: () => Promise<unknown>) {
    void run(async () => {
      await work();
      reload();
    });
  }
  const forget = (id: string) => setInvites(invites.filter((i) => i.invite !== id));
  const grantFile = (tree: string, path: string, op: "grant" | "withdraw") => {
    if (
      !access ||
      (op === "grant" &&
        !window.confirm("Allow everyone to download and edit " + access.trees.get(tree) + "/" + path + "?"))
    )
      return;
    change(() => owner(share, "grantFile", { op, tree, path, policy: access.policy }));
  };
  return (
    <>
      <p>
        {claims.length
          ? "Compare each number outside Gomsoon before approving."
          : "Only approved members can see this project."}
      </p>
      {claims.map((c) => (
        <Claim
          key={JSON.stringify([c.invite, c.device, c.code])}
          focus={approval && "device" in approval && approval.device === c.device &&
            approval.invite === c.invite ? focusRequest : undefined}
          claim={c}
          busy={busy}
          decide={(approve) =>
            run(async (current) => {
              if (approve) await prepare();
              if (!current()) return;
              await owner(share, "approve", {
                op: approve ? "approve" : "reject",
                invite: c.invite,
                device: c.device,
              });
              forget(c.invite);
              reload();
            })
          }
        />
      ))}
      {access?.people.map((p) => (
        <div className="team-row" key={p.member}>
          <b>
            <bdi>{p.name}</bdi>
            {p.role === "owner" ? " · Owner" : ""}
          </b>
          {p.role === "member" && (
            <>
              <small>Member · {p.member}</small>
              <button className="ws-btn" disabled={busy} onClick={() => manageAccess(p)}>
                AI access
              </button>
              <button
                className="ws-btn danger"
                disabled={busy}
                onClick={() => {
                  if (window.confirm("Remove " + p.name + " and stop their tasks? Downloaded copies remain."))
                    change(() => owner(share, "revoke", { member: p.member }));
                }}
              >
                Remove
              </button>
            </>
          )}
        </div>
      ))}
      {!access && !failure && <p role="status">Loading members…</p>}
      <div className="team-actions">
        <button
          className="ws-btn active"
          disabled={busy}
          onClick={() =>
            run(async (current) => {
              await prepare();
              if (!current()) return;
              const invite = await owner(share, "invite", { op: "create" }, "invite");
              setNotice("");
              setInvites([...invites, invite.body]);
            })
          }
        >
          Invite another member
        </button>
        <button className="ws-btn" disabled={busy} onClick={reload}>
          Refresh
        </button>
      </div>
      <small>Each link works once and expires after 24 hours.</small>
      {invites.map((i) => (
        <div className="team-row" key={i.invite}>
          <small>Expires {new Date(i.expiresAt).toLocaleString()}</small>
          <div className="team-actions">
            {i.link && (
              <button
                className="ws-btn"
                disabled={busy || Date.parse(i.expiresAt) <= Date.now()}
                onClick={() =>
                  run(async () => {
                    if (!i.link || Date.parse(i.expiresAt) <= Date.now()) throw new Error("expired");
                    await navigator.clipboard.writeText(i.link);
                    setNotice("Invitation copied. Share it privately.");
                  })
                }
              >
                Copy link
              </button>
            )}
            <button
              className="ws-btn"
              disabled={busy}
              onClick={() =>
                change(async () => {
                  await owner(share, "invite", { op: "cancel", invite: i.invite });
                  forget(i.invite);
                  setNotice("Invitation cancelled.");
                })
              }
            >
              Cancel invitation
            </button>
          </div>
        </div>
      ))}
      {notice && <p role="status">{notice}</p>}
      {access && (
        <>
          <details>
            <summary>Held changes ({access.held.size})</summary>
            {[...access.held].map(([id, reason]) => (
              <div key={id}>
                {id} · {reason}
              </div>
            ))}
          </details>
          <details>
            <summary>Ignored files</summary>
            <p>Allow an individual Git-ignored file. Protected files and owner exclusions stay private.</p>
            {preview?.files
              .filter((f) => f.excluded === "ignored" && !access.grants.has(JSON.stringify([f.tree, f.path])))
              .map((f) => (
                <button
                  key={JSON.stringify([f.tree, f.path])}
                  className="ws-btn"
                  disabled={busy}
                  onClick={() => grantFile(f.tree, f.path, "grant")}
                >
                  Allow {access.trees.get(f.tree)}/{f.path}
                </button>
              ))}
            <label>
              Worktree
              <select
                value={tree}
                onChange={(e) => {
                  setTree(e.target.value);
                  setPath("");
                }}
              >
                <option value="">Choose a worktree</option>
                {[...access.trees].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Relative file path
              <input value={path} onChange={(e) => setPath(e.target.value)} />
            </label>
            <button
              className="ws-btn"
              disabled={busy || !access.trees.has(tree) || !path}
              onClick={() => grantFile(tree, path, "grant")}
            >
              Allow file
            </button>
            {[...access.grants].map(([key, f]) => (
              <div key={key} className="team-row">
                {access.trees.get(f.tree)}/{f.path}
                <button className="ws-btn" disabled={busy} onClick={() => grantFile(f.tree, f.path, "withdraw")}>
                  Withdraw
                </button>
              </div>
            ))}
          </details>
          <details open={origins.length > 0}>
            <summary>Network destinations</summary>
            <p>
              Only HTTPS and npm installs with a lockfile are supported. Additional addresses stay blocked until
              approved. Approval lasts until restart. A blocked task needs a retry.
            </p>
            {origins.length > 0 && (
              <label>
                Purpose
                <input value={purpose} maxLength={200} onChange={(e) => setPurpose(e.target.value)} />
              </label>
            )}
            {origins
              .filter((o) => !access.allowed.includes(o.origin))
              .map((o) => (
                <Destination
                  key={o.origin}
                  focus={approval && "origin" in approval && approval.origin === o.origin &&
                    approval.run === o.run ? focusRequest : undefined}
                  origin={o.origin}
                  requester={access.people.find((p) => p.member === o.member)?.name ?? o.member}
                  run={o.run}
                  purpose={purpose}
                  busy={busy}
                  decide={(allow) =>
                    change(async () => {
                      const asked = { origin: o.origin, policy: access.policy };
                      await owner(
                        share,
                        "grantOrigin",
                        allow ? { ...asked, op: "grant", purpose: purpose.trim() } : { ...asked, op: "dismiss" }
                      );
                      resolveOrigin(o.origin);
                      if (allow) setPurpose("");
                    })
                  }
                />
              ))}
            {access.allowed.map((origin) => (
              <div key={origin} className="team-row">
                {origin}
                <button
                  className="ws-btn"
                  disabled={busy}
                  onClick={() =>
                    change(() => owner(share, "grantOrigin", { op: "withdraw", origin, policy: access.policy }))
                  }
                >
                  Withdraw
                </button>
              </div>
            ))}
          </details>
        </>
      )}
      <footer>
        {busy && <small role="status">Checking the host…</small>}
        {(failure || error) && <small role="alert">{failure || error}</small>}
        <button
          disabled={busy}
          className="ws-btn danger"
          onClick={() => {
            if (
              window.confirm(
                "End sharing for everyone and cancel all invitations? History and downloaded copies remain."
              )
            ) {
              void run(async () => {
                await owner(share, "end", {});
                ended();
              });
            }
          }}
        >
          End sharing
        </button>
      </footer>
    </>
  );
}

type Person = Pick<Member, "member" | "name">;

export function MemberAccess({ share, project, person, back }: {
  share: string;
  project: string;
  person: Person;
  back: () => void;
}) {
  const { member, name } = person;
  const [saved, setSaved] = useState<boolean>();
  const [allowed, setAllowed] = useState(false);
  const [failure, setFailure] = useState("");
  const { run, busy, error } = useAction(ownerIssue);
  useEffect(() => {
    let live = true;
    void aiAccess({ owner: true, share }, { member }).then((answer) => {
      if (!live) return;
      setSaved(answer.allowed);
      setAllowed(answer.allowed);
    }).catch((e) => {
      if (live) setFailure(ownerIssue(e));
    });
    return () => { live = false; };
  }, [share, member]);
  const save = () => run(async (current) => {
    if (saved === undefined || saved === allowed) return;
    await aiAccess({ owner: true, share }, { member, allowed });
    if (current()) back();
  });
  return (
    <>
      <button className="team-link" disabled={busy} onClick={back}>‹ Manage members</button>
      <br />
      <b>{project} · <bdi>{name}</bdi></b>
      <small>Member · {member}</small>
      <br />
      <p><bdi>{name}</bdi> can run tasks on this Mac without asking each time. Usage counts against your plans.</p>
      <label>
        <input type="checkbox" disabled={busy || saved === undefined} checked={allowed}
          onChange={(e) => setAllowed(e.target.checked)} />
        Allow <bdi>{name}</bdi> to run AI tasks
      </label>
      <small>Includes all supported providers in this project, now and in the future.</small>
      <small>Uses this project’s account order and automatic switching settings, including future changes.</small>
      {saved === undefined && !failure && <small role="status">Checking access…</small>}
      {(failure || error) && <small role="alert">{failure || error}</small>}
      <footer>
        <button className="ws-btn primary" disabled={busy || saved === undefined || saved === allowed} onClick={save}>
          Save access
        </button>
        <button className="ws-btn" disabled={busy} onClick={back}>Cancel</button>
      </footer>
    </>
  );
}
