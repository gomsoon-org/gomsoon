import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DaemonConfigSchema } from "@gomsoon/protocol";
import { ChatRuntimeManager } from "./chat-runtime.js";

async function setup(provider: "codex" | "claude") {
  const dir = await mkdtemp(join(tmpdir(), "rewind-"));
  const command = join(dir, "cli");
  await writeFile(command, `#!/usr/bin/env node
const fs = require('node:fs'), crypto = require('node:crypto');
const args = process.argv.slice(2);
const log = m => fs.appendFileSync('calls',JSON.stringify(m)+'\\n');
log(args);
if(args.includes('--rewind-files')) process.exit(fs.existsSync('fail')?1:0);
require('node:readline').createInterface({input:process.stdin}).on('line', line=>{
 const m=JSON.parse(line); log(m);
 const say=v=>console.log(JSON.stringify(v));
 const reply=result=>say({id:m.id,result});
 if(m.type==='user'){
  if(fs.existsSync('fail-turn')) process.exit(1);
  say({type:'system',subtype:'init',session_id:'claude-native'});
  say({type:'assistant',uuid:crypto.randomUUID(),message:{content:[{type:'text',text:'ok'}]}});
  say({type:'result',is_error:false,session_id:'claude-native'});process.exit(0);
 }
 if(m.method==='initialize')reply({});
 if(['thread/start','thread/resume'].includes(m.method))reply({thread:{id:m.params.threadId||'main'}});
 if(m.method==='thread/fork'){
  if(fs.existsSync('fail'))process.exit(1);
  const turns=JSON.parse(fs.readFileSync('turns'));
  const cut=turns.findIndex(t=>t.id===m.params.beforeTurnId);
  fs.writeFileSync('fork',JSON.stringify(fs.existsSync('ignore')?turns:turns.slice(0,cut)));
  reply({thread:{id:'fork'}});
 }
 if(m.method==='thread/turns/list'){
  const data=JSON.parse(fs.readFileSync(m.params.threadId==='fork'?'fork':'turns'));
  if(m.params.sortDirection==='desc')data.reverse();
  reply({data:data.slice(0,m.params.limit),nextCursor:null});
 }
 if(m.method==='turn/start'){
  if(fs.existsSync('fail-turn')) process.exit(1);
  const id=crypto.randomUUID();
  const turns=fs.existsSync('turns')?JSON.parse(fs.readFileSync('turns')):[];
  turns.push({id,items:[{type:'userMessage',clientId:'external',content:m.params.input}]});
  fs.writeFileSync('turns',JSON.stringify(turns));
  reply({turn:{id}});
  if(fs.existsSync('fail-after-start'))return say({method:'turn/completed',params:{turn:{id,status:'failed',error:{message:'failed'}}}});
  say({method:'turn/completed',params:{turn:{id,status:'completed'}}});
 }
});`, {mode:0o755});
  const create = () => ChatRuntimeManager.create({
    homeDir: join(dir,"home"), getConfig:()=>DaemonConfigSchema.parse({providers:{[provider]:{command}}}),
    resolveWorkspace: id=>({id,cwd:id==="new-ws"?join(dir,"forked"):dir,name:"test",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}),
  });
  const runtime = await create();
  const {sessionId:id}=await runtime.createSession({provider,workspaceId:"ws"});
  return {dir,runtime,id,create};
}

for (const provider of ["codex","claude"] as const) {
  it(`rewinds ${provider} at the selected turn, rejects stale requests and resumes the prefix`, async () => {
    const {dir,runtime,id,create}=await setup(provider);
    let chat=runtime;
    try {
      for (const prompt of ["one","two","three"]) {
        await chat.sendTurn(id,{prompt});
        await chat.waitForIdle(id);
      }
      await chat.dispose();
      chat=await create();
      const before=chat.peekSession(id)!;
      const target=before.messages[2]!;
      expect(target.rewind).toBe(provider==="codex"?"conversation":"both");
      const request={messageId:target.id,revision:before.revision};
      await writeFile(join(dir,"fail"),"1");
      await expect(chat.rewind(id,request)).rejects.toThrow();
      expect(chat.peekSession(id)).toEqual(before);
      await rm(join(dir,"fail"));
      let cut=await chat.rewind(id,request);
      expect(cut.messages.map(m=>m.text).filter(Boolean)).not.toContain("two");
      expect(cut.messages).toHaveLength(2);
      await expect(chat.rewind(id,request)).rejects.toThrow();
      if(provider==="codex"){
        const back=await chat.rewind(id,{undoToken:cut.undoRewind!,revision:cut.revision});
        expect(back.messages).toEqual(before.messages);
        expect(back.nativeId).toBe(before.nativeId);
        cut=await chat.rewind(id,{...request,revision:back.revision});
      }else expect(cut.undoRewind).toBeUndefined();
      await chat.sendTurn(id,{prompt:"replacement"});
      await chat.waitForIdle(id);
      const after=chat.peekSession(id)!;
      expect(after.undoRewind).toBeUndefined();
      expect(after.status).toBe("idle");
      const calls=await readFile(join(dir,"calls"),"utf8");
      expect(calls).toContain(provider==="codex"?'"threadId":"fork"':'--resume-session-at');
    } finally { await chat.dispose();await rm(dir,{recursive:true,force:true}); }
  });

  it(`preserves earlier ${provider} rewind points across an interrupted turn and resumes after a new boundary`, async () => {
    const {dir,runtime,id,create}=await setup(provider);
    let chat=runtime;
    try {
      const expected = provider === "codex" ? "conversation" : "both";
      const afterGap = provider === "codex" ? "conversation" : undefined;
      await chat.sendTurn(id, { prompt: "one" });
      await chat.waitForIdle(id);

      // Simulate a failed/interrupted second turn that records no anchor.
      await writeFile(join(dir, "fail-turn"), "1");
      await chat.sendTurn(id, { prompt: "two" });
      await chat.waitForIdle(id);
      await rm(join(dir, "fail-turn"));

      await chat.sendTurn(id, { prompt: "three" });
      await chat.waitForIdle(id);

      const afterThree = chat.peekSession(id)!;
      const usersAfterThree = afterThree.messages.filter(m => m.role === "user");
      expect(usersAfterThree.map(m => m.rewind)).toEqual([expected, undefined, afterGap]);

      await chat.sendTurn(id, { prompt: "four" });
      await chat.waitForIdle(id);

      // Survives daemon restart as well.
      await chat.dispose();
      chat = await create();
      const afterFour = chat.peekSession(id)!;
      const usersAfterFour = afterFour.messages.filter(m => m.role === "user");
      expect(usersAfterFour.map(m => m.rewind)).toEqual([expected, undefined, afterGap, expected]);

      // Rewinding to turn 4 keeps turns 1-3 and keeps turn 1 rewindable.
      const cutFour = await chat.rewind(id, { messageId: usersAfterFour[3]!.id, revision: afterFour.revision });
      const usersAfterCutFour = cutFour.messages.filter(m => m.role === "user");
      expect(usersAfterCutFour.map(m => m.text)).toEqual(["one", "two", "three"]);
      expect(usersAfterCutFour.map(m => m.rewind)).toEqual([expected, undefined, afterGap]);

      // Rewinding to turn 1 still works cleanly.
      const cutOne = await chat.rewind(id, { messageId: usersAfterCutFour[0]!.id, revision: cutFour.revision });
      expect(cutOne.messages).toEqual([]);
    } finally { await chat.dispose();await rm(dir,{recursive:true,force:true}); }
  });
}

it("rewinds a failed Codex turn with a native id and refuses an ignored cut", async () => {
  const {dir,runtime,id}=await setup("codex");
  try {
    await runtime.sendTurn(id,{prompt:"one"});
    await runtime.waitForIdle(id);
    await writeFile(join(dir,"fail-after-start"),"1");
    await runtime.sendTurn(id,{prompt:"two"});
    await runtime.waitForIdle(id);
    const before=runtime.peekSession(id)!;
    expect(before.status).toBe("error");
    expect(before.messages[2]?.rewind).toBe("conversation");
    const request={messageId:before.messages[2]!.id,revision:before.revision};
    await writeFile(join(dir,"ignore"),"1");
    await expect(runtime.rewind(id,request)).rejects.toThrow();
    expect(runtime.peekSession(id)).toEqual(before);
    await rm(join(dir,"ignore"));
    const cut=await runtime.rewind(id,request);
    expect(cut.messages).toHaveLength(2);
    expect(cut.status).toBe("idle");
  } finally {await runtime.dispose();await rm(dir,{recursive:true,force:true});}
});

it("recovers native Codex turns when opening an older transcript without a journal", async () => {
  const {dir,runtime,id,create}=await setup("codex");
  let chat=runtime;
  try {
    for (const prompt of ["one","two","two"]) {
      await chat.sendTurn(id,{prompt});
      await chat.waitForIdle(id);
    }
    await chat.dispose();
    const file=join(dir,"home","chat-sessions",id+".json");
    const saved=JSON.parse(await readFile(file,"utf8"));
    const native=JSON.parse(await readFile(join(dir,"turns"),"utf8"));
    native[0].items[0].clientId=saved.messages[0].id;
    native.splice(1,0,{...native[0],id:"retry"});
    await writeFile(join(dir,"turns"),JSON.stringify(native));
    delete saved.rewindHistory;
    for(const m of saved.messages) delete m.rewind;
    await writeFile(file,JSON.stringify(saved));
    chat=await create();
    await chat.getSession(id);
    await vi.waitFor(()=>expect(chat.peekSession(id)?.messages[0]?.rewind).toBe("conversation"));
    const session=chat.peekSession(id)!;
    const users=session.messages.filter(m=>m.role==="user");
    expect(users.map(m=>m.rewind)).toEqual(["conversation","conversation","conversation"]);
    const cut=await chat.rewind(id,{messageId:users[2]!.id,revision:session.revision});
    expect(cut.messages).toHaveLength(4);
    expect(JSON.parse(await readFile(join(dir,"fork"),"utf8"))).toHaveLength(3);
    const undone=await chat.rewind(id,{undoToken:cut.undoRewind!,revision:cut.revision});
    const first=await chat.rewind(id,{messageId:users[0]!.id,revision:undone.revision});
    expect(first.nativeId).toBeNull();
  } finally {await chat.dispose();await rm(dir,{recursive:true,force:true});}
});

it("carries earlier messages into a replacement first Codex turn after a gap", async () => {
  const {dir,runtime,id}=await setup("codex");
  try {
    await writeFile(join(dir,"fail-turn"),"1");
    await runtime.sendTurn(id,{prompt:"earlier request"});
    await runtime.waitForIdle(id);
    await rm(join(dir,"fail-turn"));
    await runtime.sendTurn(id,{prompt:"first native input"});
    await runtime.waitForIdle(id);
    const state=runtime.peekSession(id)!;
    await runtime.rewind(id,{messageId:state.messages[2]!.id,revision:state.revision});
    await runtime.sendTurn(id,{prompt:"replacement"});
    await runtime.waitForIdle(id);
    const turns=JSON.parse(await readFile(join(dir,"turns"),"utf8"));
    expect(turns.at(-1).items[0].content[0].text).toContain("earlier request");
  } finally {await runtime.dispose();await rm(dir,{recursive:true,force:true});}
});

it("forks only through the selected message, resumes independently and deduplicates retries", async () => {
  const {dir,runtime,id,create}=await setup("claude");
  let chat=runtime;
  try {
    for (const prompt of ["keep this context","omit this context"]) {
      await chat.sendTurn(id,{prompt});
      await chat.waitForIdle(id);
    }
    const source=chat.peekSession(id)!;
    const messageId=source.messages[1]!.id;
    const request={messageId,requestId:crypto.randomUUID(),preview:await chat.previewFork(id,messageId)};
    const make=vi.fn(async () => { await mkdir(join(dir,"forked")); return "new-ws"; });
    const [fork,retry]=await Promise.all([chat.fork(id,request,make),chat.fork(id,request,make)]);
    expect(make).toHaveBeenCalledTimes(1);
    expect(retry.sessionId).toBe(fork.sessionId);
    expect(fork.messages.map(m=>m.id)).toEqual(source.messages.slice(0,2).map(m=>m.id));
    expect(fork.messages[0]?.rewind).toBeUndefined();
    expect(fork.nativeId).toBeNull();
    expect(chat.peekSession(id)).toEqual(source);
    await chat.dispose();
    chat=await create();
    expect((await chat.fork(id,request,make)).sessionId).toBe(fork.sessionId);
    await writeFile(join(dir,"calls"),"");
    await chat.sendTurn(fork.sessionId,{prompt:"continue"});
    await chat.waitForIdle(fork.sessionId);
    const log=await readFile(join(dir,"forked","calls"),"utf8");
    expect(log).toContain("keep this context");
    expect(log).not.toContain("omit this context");
  } finally { await chat.dispose(); await rm(dir,{recursive:true,force:true}); }
});
