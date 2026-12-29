import {filterChat,inPeriod,parseQuery,textRank,tokenPattern,type FilterKey,type MessageHit,type SearchOrder} from "@gomsoon/protocol";
import {buildCommandCenterSections,type BuildCommandCenterSectionsInput,type CommandCenterItem,type CommandCenterSessionSummary} from "./search";
export const tabs=["all","sessions","messages","actions","settings"] as const;
export type Tab=typeof tabs[number];
export type SearchProject = { id: string; name: string; workspaceId: string; newWorktreeOnSend?: true };
export type Result={kind:"project"; id:string; project:SearchProject}|CommandCenterItem|{kind:"message"; id:string; hit:MessageHit; session:CommandCenterSessionSummary};
interface Group{id:Tab|"projects";title:string;items:Result[];totalCount:number}
export function withFilter(raw:string,key:FilterKey,value:string){
 const words=(raw.match(tokenPattern)??[]).filter(t=>!t.toLowerCase().startsWith(key+":"));
 if(value)words.push(key+":"+(/\s/.test(value)?'"'+value.replaceAll('"','')+'"':value));
 return words.join(" ");
}
export function unifiedResults(input:BuildCommandCenterSectionsInput & {projects?: readonly SearchProject[]},hits:MessageHit[],tab:Tab,order:SearchOrder,project:string):Group[]{
 const q=parseQuery(input.query);
 const groups:Group[]=[];
 const show=(t:Tab)=>tab==="all"||tab===t;
 const query=[...q.terms,...q.phrases].join(" ");
 if (tab === "all" && query && !Object.keys(q.filters).length) {
   const matches = (input.projects ?? []).flatMap(project => {
     const name = project.name.normalize().toLowerCase();
     if (textRank(name, q) < 3) return [];
     const rank = name === query ? 2 : name.startsWith(query) ? 1 : 0;
     return [{project, rank}];
   });
   matches.sort((a, b) => b.rank - a.rank);
   if (matches.length) groups.push({
     id: "projects", title: "Projects", totalCount: matches.length,
     items: matches.map(({project}) => ({kind: "project", id: "project:" + project.id, project})),
   });
 }
 if(show("sessions")&&!q.filters.from){
  const scored=input.sessions.flatMap(session=>{
    if(!filterChat(q,session)||!inPeriod(q,session.updatedAt))return [];
    const rank=textRank(session.title,q)||(!q.exclude.length&&textRank([session.title,session.workspaceName,session.provider].join(" "),q)?1:0);
    return rank?[{session,score:rank*10+Number(!session.archived)+Number(session.workspaceName===project)}]:[];
  });
  scored.sort((a,b)=>(order==="relevance"?b.score-a.score:0)||(order==="oldest"?1:-1)*a.session.updatedAt.localeCompare(b.session.updatedAt));
  if(scored.length)groups.push({id:"sessions",title:input.query?"Sessions":"Recent sessions",totalCount:scored.length,items:scored.slice(0,tab==="all"?5:input.maxSessions??100).map(({session})=>({kind:"session",id:"session:"+session.id,session}))});
 }
 if(show("messages")&&hits.length){
   const sessions=new Map(input.sessions.map(s=>[s.id,s]));
   const items=hits.flatMap(hit=>{
    const session=sessions.get(hit.sessionId);
    return session?[{kind:"message" as const,session,hit,id:JSON.stringify([session.id,hit.messageId])}]:[];
   });
   if(items.length)groups.push({id:"messages",title:"Messages",totalCount:items.length,items:items.slice(0,tab==="all"?5:undefined)});
 }
 if(!Object.keys(q.filters).length){
   const others=buildCommandCenterSections({...input,sessions:[],query,maxSettings:500});
   if(!query&&tab==="settings"&&input.settingsItems)others.push({id:"settings",title:"Settings",totalCount:input.settingsItems.length,items:input.settingsItems.map(item=>({kind:"setting",item,id:"setting:"+item.id}))});
   for(const g of others)if(show(g.id)){
    const items=g.items.filter(item=>!q.exclude.some(w=>(item.kind==="setting"?item.item.title:item.kind==="session"?item.session.title:item.title).toLowerCase().includes(w)));
    if(items.length)groups.push({...g,items:items.slice(0,tab==="all"?5:undefined),totalCount:items.length});
   }
 }
 return groups;
}
