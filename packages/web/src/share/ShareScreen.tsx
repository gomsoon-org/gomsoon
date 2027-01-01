import { MAX_ATTACHMENTS_PER_MESSAGE } from "@gomsoon/protocol";
import { useEffect, useRef, useState } from "react";
import type { SearchProject } from "../command-center/unified";
import { draftText, editDraft, type PromptDraft } from "../components/prompt-choices";
import { useBackHandler } from "../lib/back-stack";
import type { RemoteConnectionPhase } from "../remote-client";
import type { ReviewState, SharedPhoto, ShareProblem } from "./review";
import "./share.css";

export type ShareTarget = { chat: string } | { workspaceId: string | null; newWorktreeOnSend?: true };

export interface ShareScreenProps {
  review: ReviewState;
  photoUrl: (path: string) => string;
  /** The paired Mac, or null while none is paired. */
  host: { name: string; phase: RemoteConnectionPhase } | null;
  /** Newest first. */
  chats: readonly { id: string; title: string; place: string }[];
  projects: readonly SearchProject[];
  draftOf: (target: ShareTarget) => { written: boolean; files: number; takesPhotos: boolean };
  onWrite: (message: string) => void;
  onRemovePhoto: (photo: SharedPhoto) => void;
  onCancel: () => void;
  onAdd: (target: ShareTarget) => Promise<void>;
  onRetry: () => void;
  onPair: () => void;
}

const SHOWN_CHATS = 20;
const NEW_CHAT = "new";
const PHASES: Record<RemoteConnectionPhase, string> = {
  connected: "Connected",
  connecting: "Connecting…",
  offline: "Offline",
};

const PROBLEMS: Record<string, (names: string) => string> = {
  unreadable: (names) => `Could not open ${names}. Share it again from the app it came from.`,
  unsupported: (names) => `Left out ${names}. You can share text, links and photos.`,
  "too-large": (names) => `Left out ${names}. The limit is 50 MB a file.`,
  "too-many": (names) => `Left out ${names}. A message holds up to ${MAX_ATTACHMENTS_PER_MESSAGE} files.`,
  "no-space": (names) => `Could not save ${names}. Free some space on your phone and share it again.`,
  "text-too-long": () => "The shared text is over 100,000 characters. Share a shorter part.",
  empty: () => "Nothing came with this share. Try again from the other app.",
};

/** What ShareInbox.java calls a photo whose app gives no name. */
const UNNAMED = "photo";

function problemTexts(problems: readonly ShareProblem[]): string[] {
  const names = new Map<string, string[]>();
  for (const { reason, name } of problems) names.set(reason, [...(names.get(reason) ?? []), name]);
  return [...names].map(([reason, list]) => {
    const named = list.filter((name) => name !== UNNAMED);
    const unnamed = list.length - named.length;
    const parts = [...named, ...(unnamed === 1 ? ["a photo"] : unnamed ? [`${unnamed} photos`] : [])];
    const shown = parts.length > 3 ? `${parts.slice(0, 3).join(", ")} and ${list.length - 3} more` : parts.join(", ");
    return (PROBLEMS[reason] ?? PROBLEMS["unreadable"]!)(shown);
  });
}

/** Puts shared text below what is already written in a draft. */
export function draftWithShare(draft: PromptDraft, text: string): PromptDraft {
  if (!text) return draft;
  const written = draftText(draft).trimEnd();
  const next = written ? `${written}\n\n${text}` : text;
  return editDraft(draft, next, next.length);
}

/** What another Android app shared, the Mac and chat it goes to, and the button that puts it there. */
export function ShareScreen(props: ShareScreenProps) {
  const { review, host, chats, projects } = props;
  const [picked, setPicked] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  useBackHandler(true, () => {
    if (!review.busy) props.onCancel();
  });

  const project = projects.find((p) => p.id === projectId);
  const chat = chats.find((c) => c.id === picked);
  const projectGone = !!projectId && !project;
  const target: ShareTarget | null =
    picked === NEW_CHAT
      ? projectGone ? null : {
          workspaceId: project?.workspaceId ?? null,
          ...(project?.newWorktreeOnSend ? { newWorktreeOnSend: true as const } : {}),
        }
      : chat ? { chat: chat.id } : null;
  const draft = target && props.draftOf(target);
  const room = MAX_ATTACHMENTS_PER_MESSAGE - (draft?.files ?? 0);
  const fits = review.photos.length <= room;
  const refused = review.photos.length > 0 && draft?.takesPhotos === false;
  const connected = host?.phase === "connected";
  const empty = !review.message.trim() && review.photos.length === 0;
  const index = chats.findIndex((c) => c.id === picked);
  const shown = showAll ? chats : chats.slice(0, Math.max(SHOWN_CHATS, index + 1));

  async function add() {
    if (!target) return;
    setError(null);
    try {
      await props.onAdd(target);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this. Try again.");
    }
  }

  const alerts = [...problemTexts(review.problems), ...(error ? [error] : [])];
  return (
    <div className="share-screen" role="dialog" aria-modal="true" aria-labelledby="share-title">
      <header className="share-head">
        <button type="button" className="phone-icon" aria-label="Cancel" disabled={review.busy} onClick={props.onCancel}>
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m3.5 3.5 9 9m0-9-9 9" />
          </svg>
        </button>
        <h1 id="share-title" ref={heading} tabIndex={-1}>Share to a chat</h1>
      </header>

      <div className="share-body">
        {host && (
          <div className="share-host" role="status">
            <i className={`phone-dot${connected ? "" : host.phase === "connecting" ? " wait" : " off"}`} />
            <strong>{host.name}</strong>
            <span>{PHASES[host.phase]}</span>
            {host.phase === "offline" && (
              <button type="button" className="gm-ghost-btn" onClick={props.onRetry}>Retry</button>
            )}
          </div>
        )}
        {alerts.length > 0 && (
          <div className="share-alert" role="alert">
            {alerts.map((text) => <p key={text}>{text}</p>)}
          </div>
        )}
        {review.photos.length > 0 && (
          <ul className="share-photos" aria-label="Shared photos">
            {review.photos.map((photo, i) => (
              <li key={`${photo.share}/${photo.index}`}>
                <span>{photo.name}</span>
                <img src={props.photoUrl(photo.path)} alt="" loading="lazy" decoding="async"
                  onError={(e) => { e.currentTarget.hidden = true; }} />
                <button type="button" aria-label={`Remove photo ${i + 1} of ${review.photos.length}, ${photo.name}`} disabled={review.busy}
                  onClick={() => {
                    heading.current?.focus();
                    props.onRemovePhoto(photo);
                  }}>
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <textarea className="gm-input share-message" aria-label="Message" placeholder="Add a message" rows={3}
          value={review.message} disabled={review.busy} onChange={(e) => props.onWrite(e.target.value)} />

        {host ? (
          <fieldset className="share-chats" disabled={review.busy}>
            <legend>Choose a chat</legend>
            <label className="share-chat">
              <input type="radio" name="share-chat" checked={picked === NEW_CHAT} onChange={() => setPicked(NEW_CHAT)} />
              <span><strong className="share-new">New chat</strong><small>Stays a draft until you send it</small></span>
            </label>
            {picked === NEW_CHAT && (
              <label className="share-project">
                <span>Project</span>
                <select className="gm-input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  {projectGone && <option value={projectId} disabled>Choose a project</option>}
                  <option value="">Recents (no project)</option>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            )}
            {shown.map((c) => (
              <label key={c.id} className="share-chat">
                <input type="radio" name="share-chat" checked={picked === c.id} onChange={() => setPicked(c.id)} />
                <span><strong>{c.title}</strong><small>{c.place}</small></span>
              </label>
            ))}
            {shown.length < chats.length && (
              <button type="button" className="gm-ghost-btn" onClick={() => setShowAll(true)}>
                Show {chats.length - shown.length} more
              </button>
            )}
          </fieldset>
        ) : (
          <div className="share-pair">
            <h2>Pair with your Mac first</h2>
            <p>What you shared is kept on this phone. Come back to it after pairing.</p>
          </div>
        )}
      </div>

      <footer className="share-foot">
        {!host ? (
          <button type="button" className="share-add" onClick={props.onPair}>Pair with Mac</button>
        ) : (
          <>
            <p role="status">
              {!connected
                ? "What you shared is kept on this phone. Add it when the Mac is back."
                : refused
                  ? "The AI in this chat does not accept photos. Choose another chat or remove the photos."
                : draft && !fits
                  ? `This draft has room for ${Math.max(0, room)} more. Remove some photos.`
                  : draft && (draft.written || draft.files)
                    ? "Your unsent draft stays. This goes below it."
                    : ""}
            </p>
            <button type="button" className="share-add" disabled={!connected || !target || empty || !fits || refused || review.busy}
              onClick={() => void add()}>
              {review.busy ? "Adding…" : "Add to draft"}
            </button>
          </>
        )}
      </footer>
    </div>
  );
}
