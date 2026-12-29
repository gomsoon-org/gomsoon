import "./unified.css";
import { FolderIcon } from "../sidebar/SidebarIcons";
import { filterKeys,parseQuery,type MessageResults,type SearchOrder } from "@gomsoon/protocol";
import { searchMessages } from "../api";
import { useNotificationSound } from "../notifications/sound";
import { tabs,unifiedResults,withFilter,type Result,type SearchProject,type Tab } from "./unified";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ScreenRef } from "../plugins/app/surfaces";
import { BoltIcon, MessageIcon, SearchIcon, SectionIcon } from "../settings/icons";
import type { SettingsSearchItem } from "../settings/search";
import { usePlugins } from "../plugins/app/instance";
import { offered, pluginCommands, runCommand, shortcuts, useShortcutOverrides, APP_SHORTCUTS } from "../shortcuts/app";
import { comboLabel, isMacKeyboard } from "../shortcuts/shortcuts";
import {

  type CommandCenterSessionSummary,
} from "./search";

interface CommandCenterModalProps {
  open: boolean;
  project:string;
  projects: readonly SearchProject[];
  onNewProjectChat: (project: SearchProject) => void;
  onSelectProject: (id: string) => void;
  resume:boolean;
  onMessage:(id:string,messageId:string,query:string)=>void;
  toggles:Record<string,{enabled:boolean;toggle:()=>void}>;
  extra: {title:string;run:()=>void}[];
  sessions: readonly CommandCenterSessionSummary[];
  settingsItems: readonly SettingsSearchItem[];
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectSetting: (item: SettingsSearchItem) => void;
  onRunAction: (actionId: "open-settings" | "import-sessions" | "refresh-providers") => void;
  /** The plugin screen that is open, whose own commands are offered. */
  pluginScreen?: ScreenRef | null;
}

function describeEntry(entry: Result): {
  title: string;
  subtitle: string;
  badge: string | null;
} {
  switch (entry.kind) {
    case "project":
      return {title:entry.project.name, subtitle:"Show in sidebar", badge:null};
    case "message":
      return {title:entry.hit.text,subtitle:[entry.hit.role==="user"?"You":"AI",entry.session.title,entry.session.workspaceName,entry.hit.timestamp.slice(0,10)].join(" · "),badge:entry.session.archived?"Archived":null};
    case "command":
      return { title: entry.title, subtitle: entry.subtitle, badge: entry.shortcut };
    case "action":
      return { title: entry.title, subtitle: entry.subtitle, badge: null };
    case "session":
      return {
        title: entry.session.title,
        subtitle: `${entry.session.workspaceName} · ${entry.session.provider}`,
        badge: entry.session.archived?"Archived":entry.session.updatedAt.slice(0,10),
      };
    case "setting":
      return {
        title: entry.item.title,
        subtitle: entry.item.sectionLabel ?? "Settings section",
        badge: null,
      };
  }
}

export function CommandCenterModal({
  open,
  sessions, projects, onSelectProject, onNewProjectChat,
  settingsItems,
  onClose,
  onSelectSession,
  onSelectSetting,
  onRunAction,
  pluginScreen = null,project,resume,onMessage,toggles,extra,
}: CommandCenterModalProps) {
  const { loaded } = usePlugins();
  const overrides = useShortcutOverrides();
  const commands = useMemo(() => {
    const all = pluginCommands(loaded);
    const rows = shortcuts.rows([...APP_SHORTCUTS, ...all]);
    return offered(all, pluginScreen).map((entry) => {
      const row = rows.find((candidate) => candidate.id === entry.id)!;
      const lost = row.shadowedBy;
      return {
        kind: "command" as const,
        id: entry.id,
        title: entry.title,
        subtitle: lost ? `${entry.group} · ${comboLabel(row.current)} is used by ${lost}` : entry.group,
        shortcut: lost || !row.current ? null : comboLabel(row.current),
        run: () => runCommand(entry),
      };
    });
    // `overrides` changes what `rows` says.
  }, [loaded, overrides, pluginScreen]);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const [tab,setTab]=useState<Tab>("all");
  const [order,setOrder]=useState<SearchOrder>("relevance");
  const [filters,setFilters]=useState(false);
  const [limit,setLimit]=useState(30);
  const [result,setResult]=useState<{key:string;data?:MessageResults;failed?:boolean}>();
  const list=useRef<HTMLDivElement>(null);
  const scroll=useRef(0);
  const sound=useNotificationSound();
  const controls={...toggles};
  if(sound.available)controls["notification-sound"]={enabled:sound.enabled,toggle:()=>sound.setEnabled(!sound.enabled)};
  const q=parseQuery(query);
  const key=JSON.stringify([query,order,project,limit]);
  const searching=!!query.trim()&&(tab==="messages"||tab==="all");
  const response=searching&&result?.key===key?result:undefined;
  useEffect(()=>{
    if(!open||!searching)return;
    let stale=false;
    const run=async()=>{
      try{
        const data=await searchMessages(query,order,limit,project);
        if(stale)return;
        setResult({key,data});
        if(data.indexing)timer=setTimeout(run,600);
      }catch{if(!stale)setResult({key,failed:true})}
    };
    let timer=setTimeout(run,140);
    return ()=>{stale=true;clearTimeout(timer)};
  },[open,searching,key]);
  const sections=useMemo(()=>unifiedResults({query,sessions,projects,settingsItems,maxSessions:limit,
    commands:[...extra.map(({title,run})=>({kind:"command" as const,title,id:title,run,subtitle:"Gomsoon",shortcut:null})),...commands]},response?.data?.hits??[],tab,order,project),
    [query,sessions,projects,settingsItems,commands,extra,response,tab,order,project,limit]);
  const items=sections.flatMap(s=>s.items);
  const active=items[activeIndex]??items[0];
  const selected=active?.kind==="setting"?controls[active.item.controlId??""]:undefined;
  function reset(){
    setActiveIndex(0);setLimit(30);
    if(list.current)list.current.scrollTop=0;
  }
  function change(value:string){setQuery(value);reset()}
  function choose(t:Tab){setTab(t);reset();inputRef.current?.focus()}
  useEffect(()=>{
    const d=dialogRef.current!;
    if(!open){d.close();return}
    if(!resume){change("");setTab("all");setOrder("relevance");setFilters(false);setResult(undefined)}
    if(!d.open)d.showModal();
    const frame=requestAnimationFrame(()=>{
      inputRef.current?.focus();
      if(list.current)list.current.scrollTop=resume?scroll.current:0;
    });
    return ()=>cancelAnimationFrame(frame);
  },[open]);
  const executeItem=(entry:Result, newChat = false)=>{
    if(entry.kind==="setting"){
      const control=controls[entry.item.controlId??""];
      if(control){control.toggle();return}
    }
    scroll.current=list.current?.scrollTop??0;
    onClose();
    switch(entry.kind){
      case "project":
        // Release the modal focus trap before focusing the sidebar or composer.
        dialogRef.current?.close();
        if (newChat) onNewProjectChat(entry.project);
        else onSelectProject(entry.project.id);
        break;
      case "message":onMessage(entry.session.id,entry.hit.messageId,[...q.phrases,...q.terms].join(" "));break;
      case "session":onSelectSession(entry.session.id);break;
      case "command":entry.run();break;
      case "setting":onSelectSetting(entry.item);break;
      case "action":onRunAction(entry.actionId);break;
    }
  };
  function highlight(value:string){
    const term=[...q.phrases,...q.terms].find(t=>value.toLowerCase().includes(t));
    if(!term)return value;
    const i=value.toLowerCase().indexOf(term);
    return <>{value.slice(0,i)}<mark>{value.slice(i,i+term.length)}</mark>{value.slice(i+term.length)}</>;
  }
  const options={
    project:[...new Set(sessions.map(s=>s.workspaceName))].sort(),
    provider:[...new Set(sessions.map(s=>s.provider))],
    from:["me","ai"],is:["active","archived","running","waiting_permission","idle"],
  };
  let index=0;
  return <dialog ref={dialogRef} className="gm-cmdk-dialog gm-unified" aria-label="Search everywhere"
    onCancel={e=>{e.preventDefault();onClose()}} onClick={e=>{if(e.target===dialogRef.current)onClose()}}>
    <div className="gm-cmdk-card">
      <div className="gm-cmdk-input-bar">
        <SearchIcon size={18}/>
        <input ref={inputRef} className="gm-cmdk-input" type="search" aria-label="Search everywhere" placeholder="Search everywhere" maxLength={256}
          role="combobox" aria-expanded={open} aria-controls="gm-cmdk-listbox" aria-activedescendant={active?"gm-cmdk-opt-"+items.indexOf(active):undefined}
          value={query} onChange={e=>change(e.target.value)} onKeyDown={e=>{
            if(e.nativeEvent.isComposing)return;
            if(e.key==="Tab"&&!e.altKey&&!e.metaKey&&!e.ctrlKey){
              e.preventDefault();choose(tabs[(tabs.indexOf(tab)+(e.shiftKey?-1:1)+tabs.length)%tabs.length]!);
            }else if(e.key==="ArrowDown"||e.key==="ArrowUp"){
              e.preventDefault();if(!items.length)return;
              const i=(items.indexOf(active!)+(e.key==="ArrowDown"?1:-1)+items.length)%items.length;
              setActiveIndex(i);
              document.getElementById("gm-cmdk-opt-"+i)?.scrollIntoView({block:"nearest"});
            }else if(e.key==="Enter"){
              e.preventDefault();
              if (!active || e.repeat) return;
              const mod = isMacKeyboard() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
              executeItem(active, mod && !e.altKey && !e.shiftKey);
            }else if(e.key==="Escape"){e.preventDefault();onClose()}
          }}/>
        <button className="us-link" aria-expanded={filters} onClick={()=>setFilters(!filters)}>Filters</button>
        <button className="us-link" aria-label="Close search" onClick={onClose}>✕</button>
      </div>
      <div className="us-tabs">{tabs.map(t=><button key={t} aria-pressed={t===tab} onClick={()=>choose(t)}>{t}</button>)}</div>
      <div className="us-bar">
        {filterKeys.map(k=>q.filters[k]&&<button className="us-chip" key={k} onClick={()=>change(withFilter(query,k,""))}>{q.filters[k]} ×</button>)}
        <button className="us-link" onClick={()=>setFilters(!filters)}>+ Filter</button>
        <select aria-label="Sort results" value={order} onChange={e=>{setOrder(e.target.value as SearchOrder);reset()}}>
          <option value="relevance">Relevance</option><option value="newest">Newest</option><option value="oldest">Oldest</option>
        </select>
      </div>
      {filters&&<div className="us-filters">{filterKeys.map(k=>{
        const value=q.filters[k]??"";
        const update=(v:string)=>{change(withFilter(query,k,v));if(k==="from")setTab("messages");else if(tab==="settings"||tab==="actions")setTab("all")};
        return <label key={k}>{k}{k==="after"||k==="before"?<input type="date" value={value} onChange={e=>update(e.target.value)}/>:
          <select value={value} onChange={e=>update(e.target.value)}><option value="">Any</option>{options[k].map(v=><option key={v} value={v.toLowerCase()}>{v}</option>)}</select>}</label>
      })}</div>}
      <div className="us-body">
        <div ref={list} className="gm-cmdk-list" id="gm-cmdk-listbox" role="listbox" aria-label="Search results">
          {searching&&(!response||response.failed||response.data?.indexing||!!response.data?.failed)&&<div role="status" className="us-info">{response?.failed?"Message search unavailable":response?.data?.indexing?"Indexing conversations…":response?.data?.failed?"Some conversations could not be read":"Searching…"}</div>}
          {!items.length&&(!searching||response?.data&&!response.data.indexing)&&<div className="us-info">{tab==="messages"&&!query?"Type to search messages":"No matches"}</div>}
          {sections.map(g=><div key={g.id}>
            <div className="gm-cmdk-section-head">{g.title}
              {g.totalCount>g.items.length&&<button className="us-link" onClick={()=>tab==="all" && g.id !== "projects" ? choose(g.id) : setLimit(g.totalCount)}>Show all ({g.totalCount})</button>}
            </div>
            {g.items.map(entry=>{
              const i=index++,meta=describeEntry(entry);
              const toggle=entry.kind==="setting"?controls[entry.item.controlId??""]:undefined;
              return <button key={entry.id} id={"gm-cmdk-opt-"+i} role="option" aria-selected={active===entry}
                className={"gm-cmdk-item"+(active===entry?" active":"")} onMouseMove={()=>{if(i!==activeIndex)setActiveIndex(i)}} onClick={()=>{setActiveIndex(i);executeItem(entry)}}>
                <span className="gm-cmdk-item-left">{entry.kind==="project"?<FolderIcon size={16}/>:entry.kind==="setting"?<SectionIcon id={entry.item.section} size={16}/>:entry.kind==="session"||entry.kind==="message"?<MessageIcon size={16}/>:<BoltIcon size={16}/>}
                  <span className="gm-cmdk-item-text"><span className="gm-cmdk-item-title">{highlight(meta.title)}</span><span className="gm-cmdk-item-sub">{meta.subtitle}</span></span>
                </span><small>{toggle?toggle.enabled?"● On":"○ Off":meta.badge}</small>
              </button>
            })}
          </div>)}
          {response?.data?.more&&<button className="us-link" onClick={()=>{setTab("messages");setLimit(Math.min(200,limit+30))}} disabled={limit>=200}>{limit>=200?"Refine your search for more matches":"More messages"}</button>}
        </div>
        {active&&<div className="us-detail">
          <small>{describeEntry(active).subtitle}</small>
          {active.kind==="message"?<>
            <p>{active.hit.previous}</p><strong>{highlight(active.hit.text)}</strong><p>{active.hit.next}</p>
          </>:<><h3>{highlight(describeEntry(active).title)}</h3>
            {active.kind==="setting"&&<>{selected&&<button className="us-switch" role="switch" aria-label={active.item.title} aria-checked={selected.enabled} onClick={selected.toggle}>{selected.enabled?"On":"Off"}<i/></button>}<p>{active.item.description}</p>
            <button className="us-link" onClick={()=>{onClose();onSelectSetting(active.item)}}>Open Settings →</button></>}
            {active.kind==="session"&&<p>{active.session.archived?"Archived · ":""}{active.session.updatedAt.slice(0,10)}</p>}
          </>}
        </div>}
      </div>
      <div className="gm-cmdk-footer"><span>↑ ↓ Navigate　 Tab Switch</span>
        {active&&<button className="us-link" onClick={()=>executeItem(active)}>{selected?selected.enabled?"Turn off":"Turn on":active.kind==="project"?"Show in sidebar":active.kind==="message"?"Go to message":active.kind==="action"||active.kind==="command"?"Run":"Open"} ↵</button>}</div>
    </div>
  </dialog>
}
