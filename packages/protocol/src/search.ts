export type SearchOrder = "relevance" | "newest" | "oldest";
export const filterKeys = ["project","provider","from","is","after","before"] as const;
export type FilterKey = typeof filterKeys[number];
export const tokenPattern = /(?:[^\s"]|"[^"]*")+|"/gu;
export function parseQuery(raw: string) {
  const filters: Partial<Record<FilterKey,string>> = {};
  const terms: string[] = [], phrases: string[] = [], exclude: string[] = [];
  for (const token of raw.normalize().toLowerCase().match(tokenPattern) ?? []) {
    const key = filterKeys.find(k => token.startsWith(k + ":"));
    const plain = token.replaceAll('"','');
    if (key && plain.length > key.length + 1) filters[key] = plain.slice(key.length+1);
    else if (plain.startsWith("-") && plain.length>1) exclude.push(plain.slice(1));
    else if (plain) (token.startsWith('"') ? phrases : terms).push(plain);
  }
  return {filters,terms,phrases,exclude};
}
export type SearchQuery = ReturnType<typeof parseQuery>;
export interface SearchChat {
  workspaceName:string; provider:string; archived?:boolean; status?:string;
}
export function filterChat({filters:f}:SearchQuery,chat:SearchChat) {
  return (!f.project || chat.workspaceName.normalize().toLowerCase()===f.project)
    && (!f.provider || chat.provider===f.provider)
    && (!f.is || (f.is==="archived" ? !!chat.archived : f.is==="active" ? !chat.archived : chat.status===f.is));
}
export function inPeriod({filters:f}:SearchQuery,date:string){
  return (!f.after || date.slice(0,10)>=f.after) && (!f.before || date.slice(0,10)<f.before);
}
function near(a:string,b:string) {
  if(Math.abs(a.length-b.length)>1)return false;
  let i=0;
  while(i<a.length && a[i]===b[i])i++;
  return a.slice(i+Number(a.length>=b.length))===b.slice(i+Number(b.length>=a.length));
}
export function textRank(value:string,q:SearchQuery) {
  const text=value.normalize().toLowerCase();
  if(q.exclude.some(w=>text.includes(w))||q.phrases.some(w=>!text.includes(w)))return 0;
  const compact=text.replace(/\s/g,"");
  let rank=3;
  for(const word of q.terms){
    if(text.includes(word)) continue;
    if(compact.includes(word))rank=Math.min(rank,2);
    else if(word.length>=4 && word.length<=48 && text.split(/[^\p{L}\p{N}_]+/u).some(w=>near(word,w)))rank=1;
    else return 0;
  }
  return text===[...q.terms,...q.phrases].join(" ")?4:rank;
}
export interface MessageHit {
  sessionId:string; messageId:string; role:string; text:string; timestamp:string;
  previous?:string; next?:string; rank:number;
}
export interface MessageResults {hits:MessageHit[]; indexing:boolean; failed:number; more:boolean}

import { z } from "zod";
export const SearchRequestSchema=z.object({
  query:z.string().trim().min(1).max(256),
  limit:z.number().int().positive().max(200).default(30),
  order:z.enum(["newest","oldest","relevance"]).default("relevance"),
  project:z.string().max(256).default("")
});
