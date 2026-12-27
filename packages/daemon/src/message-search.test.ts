import { it,expect } from "vitest";
import { MessageIndex } from "./message-search.js";
it("searches only registered messages, updates and removes stale hits",async()=>{
  const index=new MessageIndex(":memory:");
  const chats=[{id:"a",version:"1",workspaceName:"Example",archived:true,provider:"codex"}];
  const read=async()=>[
    {id:"1",role:"assistant",text:"before",timestamp:"2026-12-01"},
    {id:"2",role:"user",text:"night mode alerts \uc54c\ub9bc",timestamp:"2026-12-02"},
  ];
  const find=async(q:string)=>index.search(q,"relevance",20,"");
  await index.sync(chats,read);
  expect((await find("from:me is:archived \uc54c\ub9bc")).hits[0]).toMatchObject({messageId:"2",previous:"before"});
  expect((await find("alrts")).hits).toHaveLength(1);
  expect((await find("alerts from:ai")).hits).toHaveLength(0);
  await index.sync([{...chats[0]!,version:"2"}],async()=>[...await read()].slice(0,1));
  expect((await find("alerts")).hits).toHaveLength(0);
  await index.sync([],read);
  expect((await find("before")).hits).toHaveLength(0);
  index.close();
});
