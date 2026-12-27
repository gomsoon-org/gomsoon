import { useLayoutEffect, useRef, useState } from "react";
import type { FolderListing } from "@gomsoon/protocol";
import { browseFolders } from "../api";
import { FolderIcon } from "../sidebar/SidebarIcons";
import { recentFolders, type Folder, type FolderChat } from "./folder-choices";

export function FolderPicker({ workspaces, chats, onSelect, disabled, pickFolder }: {
  pickFolder: (() => Promise<string | null>) | undefined;
  workspaces: readonly Folder[];
  chats: readonly FolderChat[];
  onSelect: (path: string) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  // A result from a closed dialog or a previous host must not update the parent form.
  useLayoutEffect(() => () => { seq.current++; }, []);
  const recent = recentFolders(workspaces, chats, query);
  function select(path: string) {
    setSelected(path);
    onSelect(path);
  }
  function filter(value: string) {
    seq.current++;
    setQuery(value);
    setListing(null);
    setBusy(false);
    setError("");
    select(value);
  }
  async function browse(path?: string, append = false) {
    const request = ++seq.current;
    setBusy(true);
    setError("");
    try {
      if (pickFolder) {
        const chosen = await pickFolder();
        if (request === seq.current && chosen) {
          setQuery(chosen);
          select(chosen);
        }
        return;
      }
      if (!append) select("");
      const page = await browseFolders(path, append ? listing?.folders.length : 0);
      if (request !== seq.current) return;
      if (append && listing) page.folders = [...listing.folders, ...page.folders];
      setListing(page);
      setQuery("");
    } catch (e) {
      if (request === seq.current) setError(e instanceof Error ? e.message : "Cannot open folder.");
    } finally {
      if (request === seq.current) setBusy(false);
    }
  }
  return (
    <fieldset className="folder-picker" disabled={disabled}>
      <input className="gm-input" aria-label="Workspace directory path"
        placeholder="Filter recent folders or paste a path" value={query}
        onChange={e => filter(e.target.value)} />
      {listing ? <>
        <div className="folder-heading">
          <button className="gm-ghost-btn" type="button" onClick={() => filter("")}>Recent</button>
          {listing.parent && <button className="gm-ghost-btn" type="button" disabled={busy}
            onClick={() => void browse(listing.parent!)}>Up one level</button>}
        </div>
        <button className="folder-row" type="button" disabled={busy} aria-pressed={selected === listing.path}
          onClick={() => select(listing.path)}><FolderIcon /><span>Use this folder<small>{listing.path}</small></span></button>
        <div className="folder-list" key={listing.path}>
          {listing.folders.map(path => <button key={path} type="button" className="folder-row" disabled={busy}
            onClick={() => void browse(path)}><FolderIcon /><span>{path.split("/").pop()}</span></button>)}
          {!listing.folders.length && <small>No subfolders</small>}
          {listing.more && <button className="gm-ghost-btn" type="button" disabled={busy}
            onClick={() => void browse(listing.path, true)}>More folders</button>}
        </div>
      </> : <>
        <div className="folder-heading">Recent folders</div>
        <div className="folder-list">
          {recent.map(w => <button key={w.id} className="folder-row" type="button" aria-pressed={selected === w.cwd}
            disabled={busy} onClick={() => select(w.cwd)}>
            <FolderIcon size={17} /><span>{w.name}<small>{w.cwd}</small></span>
          </button>)}
          {!recent.length && <small>{query ? "No matching recent folders" : "No recent folders"}</small>}
        </div>
        <button type="button" className="ws-btn folder-browse" disabled={busy} onClick={() => void browse()}>
          <FolderIcon size={17} /> Browse folders…
        </button>
      </>}
      {busy && !pickFolder && <small role="status">Reading folders…</small>}
      {error && <div role="alert">{error}</div>}
    </fieldset>
  );
}
