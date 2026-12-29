import { useTeamIndex, type TeamNavigation, type TeamProject, type Target } from "./sidebar";
import { createChatMemory } from "./state";
import { Sheet } from "./Sheet";
import { TeamChat } from "./TeamChat";
import { Changes } from "./Changes";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TeamApprovalTarget, WorkspaceRecord } from "@gomsoon/protocol";
import { Connection, JoinPanel } from "./JoinPanel";
import { MemberAccess, MemberPanel } from "./MemberPanel";
import {
  call,
  covers,
  issue,
  ownerIssue,
  owner,
  prepare,
  teamBridge,
  teamStatus,
  useAction,
  type Body,
  type Invite,
  type Preview,
  type TeamStatus,
} from "./client";

const count = (amount: number, unit: string) => amount + " " + unit + (amount === 1 ? "" : "s");
type Project = Pick<WorkspaceRecord, "id" | "name">;
export function canInvite(consent: boolean, ready: boolean) {
  return consent === true && ready === true;
}

export async function startSharing(
  project: string,
  preview: Preview,
  consent: boolean,
  current: () => boolean,
  signal?: AbortSignal
) {
  if (!consent || preview.runs || preview.automations || !preview.trees.length)
    throw new Error("not_allowed");
  await prepare();
  if (!canInvite(consent, current()) || signal?.aborted) throw new Error("interrupted");
  const id = crypto.randomUUID();
  // The original request remains authoritative if the journal has already committed.
  const cancel = () => {
    void call("owner.cancelStart", { request: id }).catch(() => {
      // Keep waiting for the start reply even if the cancellation could not be delivered.
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await owner(
      "unshared",
      "share",
      { op: "start", project, preview: preview.preview },
      "accepted",
      id
    );
    return result.share;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

type Props = {
  project: Project;
  close: () => void;
  started: (share: string, preview: Preview, late: boolean) => void;
  checkStatus?: () => void;
};
export function SharePanel({ project, preview, close, started, checkStatus }: Props & { preview: Preview }) {
  const [agree, setAgree] = useState(false);
  const { run, busy, error } = useAction(ownerIssue);
  const pending = useRef<AbortController | null>(null);
  // Cancel, Escape, a new preview and navigation all retire this exact start.
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const trees = new Map(preview.trees.map((t) => [t.tree, t.name]));
  const total = (key: "chats" | "archived") => preview.trees.reduce((n, t) => n + t[key], 0);
  const included = preview.files.filter((f) => !f.excluded).length;
  return (
    <>
      <p>Review files and chat history before you invite anyone.</p>
      <h3>Sharing scope</h3>
      <details>
        <summary>
          {count(total("chats"), "chat")}, including {total("archived")} archived
          <small>Messages, attachments and command output</small>
        </summary>
        <p>Everyone can read and continue these chats. Only history still on this Mac is included.</p>
        {preview.attachments.map((a, i) => (
          <div key={i}>
            {trees.get(a.tree)} / {a.name}
          </div>
        ))}
      </details>
      <details>
        <summary>
          {count(trees.size, "worktree")}
          <small>New worktrees and chats will be shared too.</small>
        </summary>
        {preview.trees.map((t) => (
          <div key={t.tree}>
            {t.name} · {count(t.chats, "chat")} ({t.archived} archived)
          </div>
        ))}
      </details>
      <details>
        <summary>
          {count(included, "file")} included in this list
          <small>Review {count(preview.files.length - included, "excluded file")}</small>
        </summary>
        <p>Members can download allowed files. You can allow individual Git-ignored files after starting.</p>
        {preview.files.map((f, i) => (
          <div key={i}>
            {trees.get(f.tree)} / <bdi>{f.path}</bdi>
            {f.excluded && (
              <small>
                Excluded ·{" "}
                {
                  {
                    ignored: "Ignored by Git",
                    protected: "Protected",
                    outside: "Outside the project",
                    owner: "Owner rule",
                  }[f.excluded]
                }
              </small>
            )}
          </div>
        ))}
      </details>
      {!!preview.omitted && (
        <p className="team-warning">
          {preview.omitted} entries aren’t listed. Sharing rules still apply to them.
        </p>
      )}
      {!!preview.unplaced && <p>{preview.unplaced} workspaces could not be placed.</p>}
      <p className="team-warning">
        History and command output may contain secrets. Shared tasks run on Linux only. macOS tools won’t run.
      </p>
      {!!preview.runs && (
        <p role="alert">Wait for {count(preview.runs, "private task")} to finish, then refresh.</p>
      )}
      {!!preview.automations && (
        <p role="alert">Pause {count(preview.automations, "automation")}, then refresh.</p>
      )}
      <label>
        <input type="checkbox" disabled={busy} checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        I agree to share this history and these files, including future worktrees.
      </label>
      {busy && <p role="status">Preparing isolated Linux. The first setup may download an image.</p>}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="ws-btn" onClick={close}>
          Cancel
        </button>
        <button
          className="ws-btn primary"
          disabled={!agree || busy || !!preview.runs || !!preview.automations || !trees.size}
          onClick={() =>
            run(async (current) => {
              const controller = new AbortController();
              pending.current = controller;
              try {
                const share = await startSharing(project.id, preview, agree, current, controller.signal);
                started(share, preview, controller.signal.aborted || !current());
              } catch (e) {
                checkStatus?.();
                throw e;
              } finally {
                pending.current = null;
              }
            })
          }
        >
          Start sharing
        </button>
      </footer>
    </>
  );
}

function Review(props: Props) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    owner("unshared", "share", { op: "preview", project: props.project.id }, "preview").then(
      (r) => {
        if (live) setPreview(r.body);
      },
      (e) => {
        if (live) setError(ownerIssue(e));
      }
    );
    return () => {
      live = false;
    };
  }, [props.project.id, version]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {preview || error ? (
        <button
          className="team-link"
          onClick={() => {
            setPreview(undefined);
            setError("");
            setVersion((v) => v + 1);
          }}
        >
          Refresh preview
        </button>
      ) : (
        <p role="status">Checking worktrees and history…</p>
      )}
      {preview && <SharePanel {...props} preview={preview} />}
    </>
  );
}

function Ended({ share }: { share: string }) {
  const [items, setItems] = useState<Omit<Body<"held">, "next">[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    call<Omit<Body<"held">, "next">[]>("owner.held", { share }).then(setItems, (e) => setError(issue(e)));
  }, [share]);
  return (
    <>
      <p>Sharing ended. Only the owner can review leftover changes.</p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !items ? (
        "Loading…"
      ) : !items.length ? (
        "No held changes."
      ) : (
        items.map((item) => (
          <div className="team-row" key={item.change}>
            {item.reason.replaceAll("_", " ")}
            <small>{item.unlisted ? "Files unavailable" : count(item.files.length, "file")}</small>
            <Changes
              session={{ share, owner: true }}
              ended={item}
              close={() => setItems((prev) => prev?.filter((i) => i.change !== item.change))}
            />
          </div>
        ))
      )}
    </>
  );
}

type View =
  | { kind: "menu" }
  | { kind: "review"; project: Project }
  | { kind: "join"; link: string | null }
  | { kind: "owner" | "member" | "ended"; share: string; person?: { member: string; name: string } };

interface TeamParts {
  navigation?: TeamNavigation;
  shareActions?: ReadonlyMap<string, () => void>;
  trigger?: ReactNode;
  /** The two halves of the trigger, for a phone. */
  notice?: ReactNode;
  buttons?: ReactNode;
  pending?: boolean;
  chat?: ReactNode;
  leaveRoom?: () => void;
  panel?: ReactNode;
}

export function useTeam(projects: Project[], selected: Project | null, enabled: boolean, approval?: TeamApprovalTarget): TeamParts {
  const [statusError, setStatusError] = useState(false);
  const [lateNotice, setLateNotice] = useState("");
  const [status, setStatus] = useState<TeamStatus | null>(null);
  const [view, setView] = useState<View>();
  const [claims, setClaims] = useState<Record<string, Body<"claimant">[]>>({});
  const [origins, setOrigins] = useState<Record<string, Body<"origin">[]>>({});
  const [invites, setInvites] = useState<Record<string, Invite[]>>({});
  const [previews, setPreviews] = useState<Record<string, Preview>>({});
  const [reasons, setReasons] = useState<Record<string, string | undefined>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [version, setVersion] = useState(0);
  const [retry, setRetry] = useState(0);
  const index = useTeamIndex(status, enabled, retry);
  const refresh = () => setVersion((v) => v + 1);
  const close = () => {
    setView(undefined);
    refresh();
  };
  const shown = useRef<string | null>(null);
  const workspaceIds = JSON.stringify(projects.map((p) => p.id));
  const [memory] = useState(createChatMemory);
  const [room, setRoom] = useState<{ share: string; owner: boolean; initial?: Target; serial: number }>();
  const leaveRoom = useCallback(() => {
    setRoom(undefined);
    setView(undefined);
  }, []);
  const reviewed = useRef<TeamApprovalTarget | undefined>(undefined);
  useEffect(() => {
    if (!enabled || !approval || reviewed.current === approval) return;
    reviewed.current = approval;
    setRoom(undefined);
    setView({ kind: "owner", share: approval.share });
    refresh();
  }, [enabled, approval]);
  const serial = useRef(0);
  const [target, setTarget] = useState<Target>();
  const enter = (share: string, owner: boolean, initial?: Target) => {
    setRoom({ share, owner, initial, serial: ++serial.current });
    setTarget(initial);
    setView(undefined);
  };

  useEffect(() => {
    if (!enabled) {
      setView(undefined);
      setRoom(undefined);
      setStatus(null);
      setStatusError(false);
      return;
    }
    const bridge = teamBridge();
    if (!bridge) return;
    return bridge.onUpdate((u) => {
      if (u.type === "invitation") {
        shown.current = u.link;
        setView({ kind: "join", link: u.link });
        refresh();
      } else if (u.type === "claims") {
        setClaims((prev) => ({ ...prev, [u.share]: u.claims.map((c) => c.body) }));
      } else if (u.type === "owner" && u.message.type === "origin") {
        const origin = u.message.body;
        setOrigins((prev) => ({
          ...prev,
          [u.share]: [...(prev[u.share] ?? []).filter((o) => o.origin !== origin.origin), origin],
        }));
      } else if ((u.type === "owner" || u.type === "message") && u.share === u.message.share) {
        const message = u.message;
        if (message.type === "state" && message.body.of === "share" && message.body.state === "ended") {
          memory.forget({ share: u.share, owner: u.type === "owner" });
          setRoom(r => r?.share === u.share ? undefined : r);
          setStatus(prev => prev && ({ ...prev,
            owned: prev.owned.map(o => o.share === u.share ? { ...o, ended: true } : o),
            shares: prev.shares.filter(e => e.share !== u.share),
          }));
        }
        if (
          u.type === "message" &&
          message.type === "state" &&
          message.body.of === "share" &&
          message.body.state === "active"
        ) {
          const name = message.body.name;
          setNames((prev) => ({ ...prev, [u.share]: name }));
        }
      } else if (u.type === "status" && u.share) {
        if (u.state === "leaving" || u.state === "left" || u.state === "refused")
          memory.forget({ share: u.share, owner: false });
        if (u.state === "left" || u.state === "refused")
          setRoom((r) => (!r?.owner && r?.share === u.share ? undefined : r));
        setReasons((prev) => ({ ...prev, [u.share!]: u.reason }));
        if (u.state === "left" || u.state === "refused") {
          setNames((prev) => ({ ...prev, [u.share!]: "" }));
          setStatus(prev => prev && ({ ...prev, shares: prev.shares.filter(e => e.share !== u.share) }));
          setNotice(u.reason ? issue(u.reason) : "You left the project.");
          setView((v) => (v?.kind === "member" && v.share === u.share ? { kind: "menu" } : v));
        }
        refresh();
      }
    });
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !teamBridge()) return;
    let live = true;
    void teamStatus()
      .then((next) => {
        if (!live) return;
        setStatusError(false);
        setStatus(next);
        if (!next) {
          setView(undefined);
          return;
        }
        for (const project of next.owned)
          if (project.ended) memory.forget({ share: project.share, owner: true });
        if (next.invitation && shown.current !== next.invitation) {
          shown.current = next.invitation;
          setView({ kind: "join", link: next.invitation });
        }
        for (const { share, ended } of next.owned)
          if (!ended) {
            void call<Invite[]>("owner.invites", { share })
              .then((items) => {
                if (live && Array.isArray(items))
                  setInvites((prev) => ({
                    ...prev,
                    [share]: [
                      ...(prev[share] ?? []).filter((i) => i.link),
                      ...items.filter(
                        (i) => !prev[share]?.some((old) => old.link && old.invite === i.invite)
                      ),
                    ],
                  }));
              })
              .catch(() => {
                if (live) setNotice("Couldn’t refresh outstanding invitations.");
              });
            void call<{ body: Body<"claimant"> }[]>("owner.claims", { share })
              .then((list) => {
                if (live) setClaims((prev) => ({ ...prev, [share]: list.map((c) => c.body) }));
              })
              .catch(() => {
                if (live) setNotice("Couldn’t refresh requests. Try again.");
              });
          }
      })
      .catch(() => {
        if (live) setStatusError(true);
      });
    return () => {
      live = false;
    };
  }, [enabled, version, workspaceIds, selected?.id]);

  const shareActions = useMemo(() => {
    if (!enabled || !status || statusError) return;
    const actions = new Map<string, () => void>();
    for (const project of projects) {
      if (!status.owned.some((o) => covers(o, project.id))) {
        actions.set(project.id, () => setView({ kind: "review", project }));
      }
    }
    return actions;
  }, [enabled, projects, status, statusError]);

  if (!enabled) return {};
  const warning =
    statusError || status?.storageError ? (
      <div className="team-actions" role="alert">
        {statusError
          ? "Couldn’t refresh team access."
          : "Couldn’t read saved memberships. Check the key store."}
        <button className="ws-btn" onClick={refresh}>
          Retry
        </button>
      </div>
    ) : null;
  if (!status) return { trigger: warning, notice: warning };
  const name = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const current = status.owned.find((o) => covers(o, selected?.id));
  const other =
    status.ordinary !== undefined || status.owned.length + status.shares.length > 0 || !!status.invitation;
  const pending = status.owned.some((o) => !o.ended && (claims[o.share]?.length || origins[o.share]?.length));
  const attention = !view && (warning || lateNotice) ? (
    <>
      {warning}
      {lateNotice && <span role="status">{lateNotice}</span>}
    </>
  ) : null;
  const buttons = (
    <>
      {(other || !selected) && (
        <button
          className={"ws-btn" + (pending ? " active" : "")}
          onClick={() => {
            refresh();
            setView(
              current &&
                status.ordinary === undefined &&
                status.owned.length === 1 &&
                !status.shares.length &&
                !status.invitation
                ? { kind: "owner", share: current.share }
                : { kind: "menu" }
            );
          }}
        >
          {pending ? "Team · Needs approval" : "Team"}
        </button>
      )}
    </>
  );
  const trigger = attention || other || !selected ? <div className="team-actions">{attention}{buttons}</div> : null;
  function project(share: string, owner: boolean, name: string, ids: string[], offline = false): TeamProject {
    const entry = index.get(share);
    return {
      share, owner, name, ids,
      running: new Set([...(entry?.runs.values() ?? [])].filter(r => r.active).map(r => r.chat)),
      chats: [...(entry?.chats.values() ?? [])].sort((a, b) => b.seq - a.seq).map(c => c.body),
      unavailable: offline ? "Disconnected" : statusError || entry?.error ? "Retry" : !entry || entry.loading ? "Loading…" : undefined,
      manage: () => setView({ kind: owner ? "owner" : "member", share }),
      open: target => enter(share, owner, target),
    };
  }
  const navigation: TeamNavigation = {
    projects: [
      ...status.owned.filter(o => !o.ended).map(o =>
        project(o.share, true, name(o.project), [o.project, ...(o.covered ?? [])])),
      ...status.shares.filter(e => !e.leaving).map(e =>
        project(e.share, false, names[e.share] || "Shared workspace", [], !e.connected)),
    ],
    retry: () => { refresh(); setRetry(v => v + 1); },
    selected: room && { ...room, target },
  };
  const parts = { navigation, shareActions, trigger, notice: attention, buttons, pending };
  const chat = room && (
    <TeamChat
      key={room.serial}
      initial={room.initial}
      ownerHistory={room.owner ? index.get(room.share)?.ownerHistory : undefined}
      onTarget={setTarget}
      memory={memory}
      session={room}
      pending={room.owner && !!(claims[room.share]?.length || origins[room.share]?.length)}
      manage={() => {
        refresh();
        setView({ kind: room.owner ? "owner" : "member", share: room.share });
      }}
      connected={
        !statusError &&
        (room.owner
          ? !!index.get(room.share)?.opened && status.owned.some((o) => o.share === room.share && !o.ended)
          : status.shares.some((e) => e.share === room.share && e.connected && !e.leaving))
      }
      close={() => {
        setRoom(undefined);
        setView({ kind: room.owner ? "owner" : "member", share: room.share });
      }}
      refresh={refresh}
    />
  );
  if (!view) return { ...parts, chat, leaveRoom };

  const menu = () => {
    refresh();
    setView({ kind: "menu" });
  };
  let title = "Shared projects";
  let body: ReactNode;
  if (view.kind === "menu") {
    body = (
      <>
        {status.ordinary !== undefined && (
          <>
            <label>
              <input
                type="checkbox"
                checked={status.ordinary}
                onChange={(e) => {
                  void call("ordinary", { enabled: e.target.checked }).then(refresh, (error) =>
                    setNotice(issue(error))
                  );
                }}
              />
              Use ordinary connection limits
            </label>
            <small>
              Off asks the setup server for the operator exception on new connections. Project permissions
              stay the same.
            </small>
          </>
        )}
        {status.invitation && (
          <button
            className="ws-btn active"
            onClick={() => setView({ kind: "join", link: status.invitation })}
          >
            Open invitation
          </button>
        )}
        {status.owned.map((o) => (
          <button
            className="team-link"
            key={o.share}
            onClick={() => setView({ kind: o.ended ? "ended" : "owner", share: o.share })}
          >
            {name(o.project)} · {o.ended ? "Ended · Held changes" : "Manage members"}
            {claims[o.share]?.length ? " · Requests waiting" : ""}
            {origins[o.share]?.length ? " · Network request" : ""}
          </button>
        ))}
        {status.shares.map((e) => (
          <button
            className="team-link"
            key={e.share}
            onClick={() => setView({ kind: "member", share: e.share })}
          >
            {names[e.share] || e.share} · {e.unsaved && !e.leaving && "Temporary · "}
            {e.leaving ? "Leaving" : e.connected ? "Connected" : "Disconnected"}
          </button>
        ))}
        {!other && <p>Open an invitation on this Mac to join a workspace.</p>}
        {projects
          .filter((p) => !status.owned.some((o) => covers(o, p.id)))
          .map((p) => (
            <button className="team-link" key={p.id} onClick={() => setView({ kind: "review", project: p })}>
              Share {p.name}…
            </button>
          ))}
        <footer>
          <button className="ws-btn" onClick={close}>
            Close
          </button>
        </footer>
      </>
    );
  } else if (view.kind === "join") {
    title = "Join a workspace";
    body = (
      <JoinPanel
        key={view.link}
        link={view.link}
        close={close}
        joined={(share) => {
          refresh();
          setView({ kind: "member", share });
        }}
      />
    );
  } else if (view.kind === "review") {
    title = "Share " + view.project.name;
    body = (
      <Review
        key={view.project.id}
        project={view.project}
        close={close}
        checkStatus={refresh}
        started={(share, preview, late) => {
          setPreviews((prev) => ({ ...prev, [share]: preview }));
          refresh();
          if (late) {
            setLateNotice(
              "Sharing is on for " + view.project.name + ". The start completed before cancellation."
            );
          } else {
            setView({ kind: "owner", share });
          }
        }}
      />
    );
  } else {
    const { share, kind } = view;
    const entry = status.shares.find((e) => e.share === share);
    const project = status.owned.find((o) => o.share === share);
    const back = () => setView({ kind, share });
    if (kind === "ended") {
      title = "Held changes";
      body = <Ended key={share} share={share} />;
    } else if (kind === "owner" && project && !project.ended && view.person) {
      title = "AI access for " + view.person.name;
      body = (
        <MemberAccess
          key={share + ":" + view.person.member}
          share={share}
          project={name(project.project)}
          person={view.person}
          back={back}
        />
      );
    } else if (kind === "owner" && project && !project.ended) {
      title = "Manage members";
      body = (
        <>
          <b>{name(project.project)}</b>
          <button className="ws-btn primary" disabled={!index.get(share)?.opened} onClick={() => enter(share, true)}>
            Open team chat
          </button>
          <MemberPanel
            key={share}
            share={share}
            approval={approval?.share === share ? approval : undefined}
            claims={claims[share] ?? []}
            origins={origins[share] ?? []}
            preview={previews[share]}
            invites={invites[share] ?? []}
            setInvites={(items) => setInvites((prev) => ({ ...prev, [share]: items }))}
            refresh={refresh}
            manageAccess={(person) => setView({ kind, share, person })}
            ended={() => {
              setLateNotice("");
              refresh();
              setView({ kind: "ended", share });
            }}
            resolveOrigin={(origin) =>
              setOrigins((prev) => ({
                ...prev,
                [share]: prev[share]?.filter((o) => o.origin !== origin) ?? [],
              }))
            }
          />
        </>
      );
    } else if (kind === "member" && entry) {
      title = entry.leaving
        ? "Leaving project"
        : entry.connected
          ? names[share] || "Shared workspace"
          : "Host unavailable";
      body = (
        <>
          <Connection key={share} entry={{ ...entry, reason: reasons[share] }} refresh={refresh} />
          {entry.connected && !entry.leaving && (
            <button className="ws-btn primary" onClick={() => enter(share, false)}>
              Open team chat
            </button>
          )}
          <footer>
            <button className="ws-btn" onClick={menu}>
              All projects
            </button>
          </footer>
        </>
      );
    } else
      body = (
        <>
          <p>Checking project access…</p>
          <button className="ws-btn" onClick={menu}>
            All projects
          </button>
        </>
      );
  }
  return {
    ...parts,
    chat,
    leaveRoom,
    panel: (
      <Sheet title={title} close={close}>
        {warning}
        {lateNotice && view.kind !== "join" && (
          <div role="status">
            {lateNotice}
            <button className="team-link" onClick={() => setLateNotice("")}>
              Dismiss
            </button>
          </div>
        )}
        {notice && view.kind !== "join" && <p role="status">{notice}</p>}
        {body}
      </Sheet>
    ),
  };
}
