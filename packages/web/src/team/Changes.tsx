import { useEffect, useState } from "react";
import { call, issue, teamRequest, useAction, type Body, type Session } from "./client";
import type { Change } from "./state";

export function FileActions({
  session,
  kind,
  body,
  name,
}: {
  session: Session;
  kind: "download" | "attachment" | "heldFile";
  body: object;
  name: string;
}) {
  const action = useAction();
  const [result, setResult] = useState<string>();
  const args = { share: session.share, kind, body, name };
  const prefix = session.owner ? "owner." : "";
  return (
    <>
      <div className="team-actions">
        <button
          className="ws-btn"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              const file = await call<{ text: string | null; size: number }>(prefix + "view", args);
              setResult(
                file.text === null
                  ? "Preview unavailable. Save a copy to open it."
                  : file.text || "Empty file"
              );
            })
          }
        >
          View {kind === "heldFile" ? "held" : kind === "download" ? "current" : "attachment"}
        </button>
        <button
          className="ws-btn"
          disabled={action.busy}
          onClick={() =>
            action.run(async () => {
              const result = await call<{ saved: boolean }>(prefix + "save", args);
              setResult(result.saved ? "Copy saved." : "Save cancelled.");
            })
          }
        >
          Save {kind === "heldFile" ? "held " : ""}copy…
        </button>
      </div>
      {action.error && <p role="alert">{action.error}</p>}
      {result && (
        <pre role="status" className="team-preview">
          {result}
        </pre>
      )}
    </>
  );
}

type Held = Omit<Body<"held">, "next">;
export async function heldFiles(session: Session, target: Change) {
  const { tree, change, revision } = target;
  let cursor: string | null = null;
  const files: Held["files"] = [];
  for (;;) {
    const answer = await teamRequest(session, "held", { tree, change, cursor });
    if (
      answer.type !== "held" ||
      answer.body.tree !== tree ||
      answer.body.change !== change ||
      answer.body.revision !== revision
    )
      throw new Error("stale");
    const page: Body<"held"> = answer.body;
    files.push(...page.files);
    if (page.next === null) return { ...page, files };
    if (page.next === cursor) throw new Error("stale");
    cursor = page.next;
  }
}
export function Changes({
  session,
  ended,
  target,
  close,
  author,
}: {
  session: Session;
  ended?: Held;
  target?: Change;
  close: () => void;
  author?: string;
}) {
  const [item, setItem] = useState<Held | undefined>(ended);
  const [confirmation, setConfirmation] = useState<"retry" | "discard">();
  const [error, setError] = useState("");
  const action = useAction();
  const { share, owner } = session;
  useEffect(() => {
    if (!target) return;
    let live = true;
    void heldFiles({ share, owner }, target).then(
      (data) => {
        if (live) setItem(data);
      },
      (e) => {
        if (live) setError(issue(e));
      }
    );
    return () => {
      live = false;
    };
  }, [target, share, owner]);
  if (ended && !owner) return null;
  if (!item) return <p role="status">{error || "Loading changes…"}</p>;
  const { tree, change, revision } = item;
  const decide = () =>
    action.run(async (current) => {
      if (!confirmation) return;
      if (ended) {
        if (!owner || confirmation !== "discard") return;
        await call("owner.discard", { share, change, revision });
      } else {
        const answer = await teamRequest(session, "resolve", {
          tree,
          change,
          revision,
          resolution: confirmation,
        });
        if (answer.type !== "accepted") throw new Error("invalid");
      }
      if (current()) close();
    });
  return (
    <>
      {!ended && (
        <p>
          {author} · {item.reason.replaceAll("_", " ")}. Nothing in this set has been applied.
        </p>
      )}
      {item.unlisted && <p role="alert">Some files could not be checked.</p>}
      {item.files.map(({ path, change: kind, conflict }) => (
        <div className="team-row" key={path}>
          <b>{path}</b>
          <small className={conflict ? "team-warning" : undefined}>
            {kind}
            {conflict === true
              ? " · Conflict at last check"
              : conflict === false
                ? " · Held with the set"
                : ""}
          </small>
          {!ended && (
            <FileActions
              session={session}
              kind="download"
              body={{ tree, path }}
              name={path.split("/").at(-1)!}
            />
          )}
          {kind !== "deleted" && (
            <FileActions
              session={session}
              kind="heldFile"
              body={{ tree, change, revision, path }}
              name={path.split("/").at(-1)!}
            />
          )}
        </div>
      ))}
      {action.error && <p role="alert">{action.error}</p>}
      {confirmation && (
        <p role="alert">
          {confirmation === "discard"
            ? "Permanently discard the whole set? This cannot be undone."
            : "Recheck and apply the entire set if it no longer conflicts?"}
        </p>
      )}
      <footer className="team-actions">
        {confirmation ? (
          <>
            <button className="ws-btn" disabled={action.busy} onClick={() => setConfirmation(undefined)}>
              Cancel
            </button>
            <button
              className={confirmation === "discard" ? "ws-btn danger" : "ws-btn primary"}
              disabled={action.busy}
              onClick={decide}
            >
              {confirmation === "discard" ? "Discard entire set" : "Retry entire set"}
            </button>
          </>
        ) : (
          <>
            <button className="ws-btn danger" onClick={() => setConfirmation("discard")}>
              Discard…
            </button>
            {!ended && (
              <button className="ws-btn primary" onClick={() => setConfirmation("retry")}>
                Retry application…
              </button>
            )}
          </>
        )}
      </footer>
    </>
  );
}

export function Downloads({
  session,
  tree,
  name,
  close,
}: {
  session: Session;
  tree: string;
  name: string;
  close: () => void;
}) {
  const [files, setFiles] = useState<string[]>([]),
    [selected, setSelected] = useState(""),
    [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const { share, owner } = session;
  const [cursor, setCursor] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void teamRequest({ share, owner }, "files", { tree, cursor })
      .then((answer) => {
        if (!live) return;
        if (answer.type !== "files" || answer.body.tree !== tree) throw new Error("stale");
        const page = answer.body;
        setFiles((old) => (cursor ? [...old, ...page.files] : page.files));
        setNext(page.next);
        setSelected((old) => old || page.files[0] || "");
      })
      .catch((e) => {
        if (live) setError(issue(e));
      });
    return () => {
      live = false;
    };
  }, [tree, share, owner, cursor]);
  return (
    <>
      <p>Choose a file to save on this Mac.</p>
      <h3>{name}</h3>
      {error && <p role="alert">{error}</p>}
      {files.map((path) => (
        <button
          className="team-file"
          key={path}
          aria-pressed={selected === path}
          onClick={() => setSelected(path)}
        >
          {path}
        </button>
      ))}
      {next && (
        <button className="team-link" onClick={() => setCursor(next)}>
          More files
        </button>
      )}
      <p>A downloaded copy won’t update with the project.</p>
      {selected && (
        <div key={selected}>
          <b>{selected}</b>
          <FileActions
            session={session}
            kind="download"
            body={{ tree, path: selected }}
            name={selected.split("/").at(-1)!}
          />
        </div>
      )}
      <footer>
        <button className="ws-btn" onClick={close}>
          Cancel
        </button>
      </footer>
    </>
  );
}
