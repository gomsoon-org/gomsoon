import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { filterChat, inPeriod, parseQuery, textRank, type MessageHit, type MessageResults, type SearchChat, type SearchOrder } from "@gomsoon/protocol";

interface Chat extends SearchChat {id:string; version:string}
interface Message {id:string; role:string; text:string; timestamp:string}
type ReadMessages=(id:string)=>Promise<readonly Message[] | null>;

// Encode adjacent code units as safe FTS terms, including two-character CJK words.
// Original text is always checked after candidate selection.
function pairs(value:string) {
  const s=value.normalize().toLowerCase().replace(/\s/g,"");
  const tokens=new Set<string>();
  for(let i=1;i<s.length;i++)tokens.add("p"+(s.charCodeAt(i-1)*65536+s.charCodeAt(i)).toString(36));
  return [...tokens];
}
function candidates(word:string,fuzzy:boolean) {
  if(word.length<2)return "";
  if(fuzzy && word.length>=4 && word.length<=48){
    // A single edit leaves at least one half intact.
    const mid=Math.floor(word.length/2);
    return "("+[word.slice(0,mid),word.slice(mid)].map(w=>pairs(w).join(" AND ")).join(" OR ")+")";
  }
  return pairs(word).slice(0,24).join(" AND ");
}
function excerpt(s:string,q:ReturnType<typeof parseQuery>){
  const lower=s.toLowerCase();
  const index=[...q.phrases,...q.terms].map(w=>lower.indexOf(w)).find(n=>n>=0)??0;
  const start=Math.max(0,index-90);
  return (start?"...":"")+s.slice(start,start+280)+(s.length>start+280?"...":"");
}

export class MessageIndex {
  private db:DatabaseSync;
  private chats=new Map<string,Chat>();
  private pending?:Promise<void>;
  private closed=false;
  private failed=0;
  constructor(path:string){
    this.db=new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS versions(chat TEXT PRIMARY KEY, version TEXT);
      CREATE TABLE IF NOT EXISTS messages(chat TEXT, pos INTEGER, id TEXT, role TEXT, text TEXT, timestamp TEXT, UNIQUE(chat,pos));
      CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(pairs,detail=none,columnsize=0);
      CREATE TRIGGER IF NOT EXISTS drop_terms AFTER DELETE ON messages BEGIN
        DELETE FROM terms WHERE rowid=old.rowid;
      END;
    `);
  }
  close(){this.closed=true;this.db.close()}
  sync(chats:Chat[],read:ReadMessages){
    this.chats=new Map(chats.map(c=>[c.id,c]));
    if(!this.pending)this.pending=this.refresh(read).finally(()=>{this.pending=undefined});
    return this.pending;
  }
  private async refresh(read:ReadMessages){
    this.failed=0;
    const versions=new Map(this.db.prepare("SELECT * FROM versions").all().map(r=>[String(r.chat),r.version]));
    const remove=this.db.prepare("DELETE FROM messages WHERE chat=? AND pos>=?");
    const insert=this.db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?)");
    const save=this.db.prepare("INSERT OR REPLACE INTO versions VALUES(?,?)");
    const index=this.db.prepare("INSERT INTO terms(rowid,pairs) VALUES(?,?)");
    for(const id of versions.keys())if(!this.chats.has(id)){
      remove.run(id,0);
      this.db.prepare("DELETE FROM versions WHERE chat=?").run(id);
    }
    for(const chat of this.chats.values()){
      if(this.closed)return;
      if(versions.get(chat.id)===chat.version)continue;
      await yieldTurn();
      if(this.closed)return;
      try{
        const messages=await read(chat.id);
        if(this.closed)return;
        if(!messages){this.failed++;continue}
        const rows=messages.filter(m=>(m.role==="user"||m.role==="assistant")&&m.text);
        const prior=this.db.prepare("SELECT * FROM messages WHERE chat=? ORDER BY pos");
        let pos=0;
        for(const old of prior.iterate(chat.id)){
          const m=rows[pos];
          if(!m||old.id!==m.id||old.text!==m.text||old.timestamp!==m.timestamp||old.role!==m.role)break;
          pos++;
        }
        this.db.exec("BEGIN");
        try{
          remove.run(chat.id,pos);
          for(;pos<rows.length;pos++){
            const m=rows[pos]!;
            const r=insert.run(chat.id,pos,m.id,m.role,m.text,m.timestamp);
            index.run(r.lastInsertRowid,pairs(m.text).join(" "));
          }
          save.run(chat.id,chat.version);
          this.db.exec("COMMIT");
        }catch(e){this.db.exec("ROLLBACK");throw e}
      }catch{this.failed++}
    }
  }
  async search(raw:string,order:SearchOrder,limit:number,project:string):Promise<MessageResults>{
    const q=parseQuery(raw);
    const match=[...q.terms.map(w=>candidates(w,true)),...q.phrases.map(w=>candidates(w.replace(/\s/g,""),false))].filter(Boolean).join(" AND ");
    const sql=match?"SELECT m.* FROM terms JOIN messages m ON m.rowid=terms.rowid WHERE terms MATCH ?":"SELECT * FROM messages";
    const found:(MessageHit & {pos:number})[]=[];
    const compare=(a:MessageHit,b:MessageHit)=>(order==="relevance"?b.rank-a.rank:0)||
      (order==="oldest"?1:-1)*a.timestamp.localeCompare(b.timestamp);
    let more=false;
    const stmt=this.db.prepare(sql);
    for(const r of stmt.iterate(...(match?[match]:[]))){
      const chat=this.chats.get(String(r.chat));
      if(!chat||!filterChat(q,chat)||!inPeriod(q,String(r.timestamp)))continue;
      if(q.filters.from && r.role!==(q.filters.from==="me"?"user":q.filters.from==="ai"?"assistant":q.filters.from))continue;
      const text=String(r.text);
      const rank=textRank(text,q);
      if(!rank)continue;
      found.push({sessionId:chat.id,messageId:String(r.id),timestamp:String(r.timestamp),role:String(r.role),
        text:excerpt(text,q),pos:Number(r.pos),rank:rank*10+Number(!chat.archived)+Number(chat.workspaceName===project)+Number(r.role==="user")*2});
      if(found.length>limit*2){found.sort(compare);found.length=limit;more=true}
    }
    const neighbor=this.db.prepare("SELECT text FROM messages WHERE chat=? AND pos=?");
    const hits=found.sort(compare).slice(0,limit).map(({pos,...hit})=>({
      ...hit, previous:String(neighbor.get(hit.sessionId,pos-1)?.text??"").slice(-200),
      next:String(neighbor.get(hit.sessionId,pos+1)?.text??"").slice(0,200)
    }));
    return {hits,more:more||found.length>limit,indexing:!!this.pending,failed:this.failed};
  }
}
