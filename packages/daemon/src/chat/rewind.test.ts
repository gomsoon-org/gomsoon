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
  if(fs.existsSync('hang-turn')) return;
  if(fs.existsSync('fail-after-uuid')){
   say({type:'assistant',uuid:crypto.randomUUID(),error:'rate_limit',message:{content:[{type:'text',text:'limit'}]}});
   process.exit(1);
  }
  if(fs.existsSync('fail-turn')) process.exit(1);
  const sid = args.includes('--fork-session') && fs.existsSync('fork-sid') ? fs.readFileSync('fork-sid','utf8').trim() : 'claude-native';
  say({type:'system',subtype:'init',session_id:sid});
  say({type:'assistant',uuid:crypto.randomUUID(),message:{content:[{type:'text',text:'ok'}]}});
  say({type:'result',is_error:false,session_id:sid});process.exit(0);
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
  const create = (extraEnv?: Record<string, string>) => ChatRuntimeManager.create({
    homeDir: join(dir,"home"), getConfig:()=>DaemonConfigSchema.parse({providers:{[provider]:{command, env: extraEnv}}}),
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
      const failedExpected = provider === "claude" ? "conversation" : undefined;
      await chat.sendTurn(id, { prompt: "one" });
      await chat.waitForIdle(id);

      // Simulate a failed/interrupted second turn.
      await writeFile(join(dir, "fail-turn"), "1");
      await chat.sendTurn(id, { prompt: "two" });
      await chat.waitForIdle(id);
      await rm(join(dir, "fail-turn"));

      await chat.sendTurn(id, { prompt: "three" });
      await chat.waitForIdle(id);

      const afterThree = chat.peekSession(id)!;
      const usersAfterThree = afterThree.messages.filter(m => m.role === "user");
      expect(usersAfterThree.map(m => m.rewind)).toEqual([expected, failedExpected, expected]);

      await chat.sendTurn(id, { prompt: "four" });
      await chat.waitForIdle(id);

      // Survives daemon restart as well.
      await chat.dispose();
      chat = await create();
      const afterFour = chat.peekSession(id)!;
      const usersAfterFour = afterFour.messages.filter(m => m.role === "user");
      expect(usersAfterFour.map(m => m.rewind)).toEqual([expected, failedExpected, expected, expected]);

      // Rewinding to turn 4 keeps turns 1-3 and keeps turn 1 rewindable.
      const cutFour = await chat.rewind(id, { messageId: usersAfterFour[3]!.id, revision: afterFour.revision });
      const usersAfterCutFour = cutFour.messages.filter(m => m.role === "user");
      expect(usersAfterCutFour.map(m => m.text)).toEqual(["one", "two", "three"]);
      expect(usersAfterCutFour.map(m => m.rewind)).toEqual([expected, failedExpected, expected]);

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

it("rewinds a cancelled or failed Claude turn as conversation-only with undo and preserves resumeAt on fork", async () => {
  const {dir,runtime,id}=await setup("claude");
  try {
    // Turn 1 succeeds with a file checkpoint.
    await runtime.sendTurn(id, { prompt: "one" });
    await runtime.waitForIdle(id);

    // Turn 2 is stopped by the user before Claude emits any assistant message.
    await writeFile(join(dir, "hang-turn"), "1");
    await runtime.sendTurn(id, { prompt: "Q1: A" });
    await runtime.cancelTurn(id, "user_cancel");
    await runtime.waitForIdle(id);
    await rm(join(dir, "hang-turn"));

    const afterCancel = runtime.peekSession(id)!;
    expect(afterCancel.status).toBe("idle");
    const cancelledUser = afterCancel.messages[2]!;
    expect(cancelledUser.text).toBe("Q1: A");
    expect(cancelledUser.rewind).toBe("conversation");

    // Rewinding a conversation-only Claude turn must not call --rewind-files, and must offer Undo.
    await writeFile(join(dir, "calls"), "");
    const cut = await runtime.rewind(id, { messageId: cancelledUser.id, revision: afterCancel.revision });
    expect(cut.messages).toHaveLength(2);
    expect(cut.undoRewind).toBeTruthy();
    expect(await readFile(join(dir, "calls"), "utf8")).not.toContain("--rewind-files");

    // Undo restores the cancelled turn.
    const undone = await runtime.rewind(id, { undoToken: cut.undoRewind!, revision: cut.revision });
    expect(undone.messages).toHaveLength(4);
    expect(undone.undoRewind).toBeUndefined();

    // Rewind again, cancel the replacement before fork, then send a real replacement that forks to a new nativeId.
    const cut2 = await runtime.rewind(id, { messageId: cancelledUser.id, revision: undone.revision });
    await writeFile(join(dir, "hang-turn"), "1");
    await runtime.sendTurn(id, { prompt: "aborted replacement" });
    await runtime.cancelTurn(id, "user_cancel");
    await runtime.waitForIdle(id);
    await rm(join(dir, "hang-turn"));

    await writeFile(join(dir, "fork-sid"), "claude-forked-2");
    await writeFile(join(dir, "calls"), "");
    await runtime.sendTurn(id, { prompt: "real replacement" });
    await runtime.waitForIdle(id);
    const calls = await readFile(join(dir, "calls"), "utf8");
    expect(calls).toContain("--resume-session-at");
    expect(calls).toContain("--fork-session");

    // After forking to a new session id, turn 1 remains rewindable (conversation-only) and the new turn is rewindable.
    const afterFork = runtime.peekSession(id)!;
    expect(afterFork.nativeId).toBe("claude-forked-2");
    const users = afterFork.messages.filter(m => m.role === "user");
    expect(users.map(m => m.rewind)).toEqual(["conversation", "conversation", "both"]);
  } finally { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); }
});

it("rewinds a failed Claude turn in error status and a failed first turn without nativeId", async () => {
  const {dir,runtime,id}=await setup("claude");
  try {
    await writeFile(join(dir, "fail-turn"), "1");
    await runtime.sendTurn(id, { prompt: "first failed" });
    await runtime.waitForIdle(id);
    await rm(join(dir, "fail-turn"));

    const failedFirst = runtime.peekSession(id)!;
    expect(failedFirst.status).toBe("error");
    expect(failedFirst.nativeId).toBeNull();
    expect(failedFirst.messages[0]?.rewind).toBe("conversation");

    const cut = await runtime.rewind(id, { messageId: failedFirst.messages[0]!.id, revision: failedFirst.revision });
    expect(cut.messages).toEqual([]);
    expect(cut.status).toBe("idle");
    expect(cut.undoRewind).toBeTruthy();

    const undone = await runtime.rewind(id, { undoToken: cut.undoRewind!, revision: cut.revision });
    expect(undone.messages).toHaveLength(2);

    // Sending a successful second turn after a failed first turn (nativeId: null -> real) keeps both rewindable.
    await runtime.sendTurn(id, { prompt: "second succeeded" });
    await runtime.waitForIdle(id);
    const afterSecond = runtime.peekSession(id)!;
    expect(afterSecond.nativeId).toBe("claude-native");
    expect(afterSecond.messages.filter(m => m.role === "user").map(m => m.rewind)).toEqual(["conversation", "both"]);
  } finally { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); }
});

it("preserves resumeAt when a replacement fails after emitting an error assistant UUID without forking", async () => {
  const {dir,runtime,id}=await setup("claude");
  try {
    await runtime.sendTurn(id, { prompt: "one" });
    await runtime.waitForIdle(id);
    await runtime.sendTurn(id, { prompt: "two" });
    await runtime.waitForIdle(id);
    const before = runtime.peekSession(id)!;
    await runtime.rewind(id, { messageId: before.messages[2]!.id, revision: before.revision });

    // Replacement emits an assistant error UUID but exits 1 without committing a forked nativeId.
    await writeFile(join(dir, "fail-after-uuid"), "1");
    await runtime.sendTurn(id, { prompt: "errored replacement" });
    await runtime.waitForIdle(id);
    await rm(join(dir, "fail-after-uuid"));

    // Next replacement must still pass --resume-session-at!
    await writeFile(join(dir, "calls"), "");
    await runtime.sendTurn(id, { prompt: "final replacement" });
    await runtime.waitForIdle(id);
    const calls = await readFile(join(dir, "calls"), "utf8");
    expect(calls).toContain("--resume-session-at");
  } finally { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); }
});

it("ignores isCompactSummary entries and keeps boundary protection across unmatched gaps in Claude JSONL recovery", async () => {
  const {dir,runtime,id,create}=await setup("claude");
  let chat=runtime;
  try {
    for (const prompt of ["one", "unmatched-image-turn", "three"]) {
      await chat.sendTurn(id, { prompt });
      await chat.waitForIdle(id);
    }
    await chat.dispose();
    const file = join(dir, "home", "chat-sessions", id + ".json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    const u1 = saved.messages[0];
    const u3 = saved.messages[4];
    const u1Uuid = crypto.randomUUID(), a1Pre = crypto.randomUUID(), a1Post = crypto.randomUUID();
    const u3Uuid = crypto.randomUUID(), a3Uuid = crypto.randomUUID();

    const claudeCfg = join(dir, "claude-cfg");
    const projDir = join(claudeCfg, "projects", "-test-proj");
    await mkdir(projDir, { recursive: true });
    await writeFile(join(projDir, `${saved.nativeId}.jsonl`), [
      JSON.stringify({ type: "user", uuid: u1Uuid, timestamp: u1.timestamp, isSidechain: false, message: { role: "user", content: "one" } }),
      JSON.stringify({ type: "assistant", uuid: a1Pre, timestamp: u1.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "pre" }] } }),
      JSON.stringify({ type: "user", uuid: crypto.randomUUID(), timestamp: u1.timestamp, isSidechain: false, isCompactSummary: true, message: { role: "user", content: "summary" } }),
      JSON.stringify({ type: "assistant", uuid: a1Post, timestamp: u1.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "post" }] } }),
      // Turn 2 is omitted / image-only in JSONL (unmatched gap).
      JSON.stringify({ type: "user", uuid: u3Uuid, timestamp: u3.timestamp, isSidechain: false, message: { role: "user", content: "three" } }),
      JSON.stringify({ type: "assistant", uuid: a3Uuid, timestamp: u3.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
    ].join("\n") + "\n");

    delete saved.rewindHistory;
    for (const m of saved.messages) delete m.rewind;
    await writeFile(file, JSON.stringify(saved));

    chat = await create({ CLAUDE_CONFIG_DIR: claudeCfg });
    await chat.getSession(id);
    await vi.waitFor(() => expect(chat.peekSession(id)?.messages[0]?.rewind).toBe("conversation"));
    const session = chat.peekSession(id)!;
    // Turn 1 is recovered; turn 2 is an unmatched gap so turn 3 must stay boundary-protected (undefined), not misaligned!
    expect(session.messages.filter(m => m.role === "user").map(m => m.rewind)).toEqual(["conversation", undefined, undefined]);
  } finally { await chat.dispose(); await rm(dir, { recursive: true, force: true }); }
});

it("recovers Claude rewind points from native JSONL including trailing cancelled turns and boundary anchors", async () => {
  const {dir,runtime,id,create}=await setup("claude");
  let chat=runtime;
  try {
    for (const prompt of ["one", "two", "three"]) {
      await chat.sendTurn(id, { prompt });
      await chat.waitForIdle(id);
    }
    await writeFile(join(dir, "hang-turn"), "1");
    await chat.sendTurn(id, { prompt: "Q1: A" });
    await chat.cancelTurn(id, "user_cancel");
    await chat.waitForIdle(id);
    await rm(join(dir, "hang-turn"));
    await chat.dispose();

    // Simulate an older/imported session whose journal only has a boundary anchor for turn 3 (missing turns 1, 2 and trailing cancelled turn 4).
    const file = join(dir, "home", "chat-sessions", id + ".json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    const u1 = saved.messages[0];
    const u2 = saved.messages[2];
    const u3 = saved.messages[4];
    const u1Uuid = crypto.randomUUID(), a1Uuid = crypto.randomUUID();
    const u2Uuid = crypto.randomUUID(), a2Uuid = crypto.randomUUID();
    const u3Uuid = crypto.randomUUID(), a3Uuid = crypto.randomUUID();

    const claudeCfg = join(dir, "claude-cfg");
    const projDir = join(claudeCfg, "projects", "-test-proj");
    await mkdir(projDir, { recursive: true });
    await writeFile(join(projDir, `${saved.nativeId}.jsonl`), [
      JSON.stringify({ type: "user", uuid: u1Uuid, timestamp: u1.timestamp, isSidechain: false, message: { role: "user", content: "one" } }),
      JSON.stringify({ type: "assistant", uuid: a1Uuid, timestamp: u1.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      JSON.stringify({ type: "user", uuid: u2Uuid, timestamp: u2.timestamp, isSidechain: false, message: { role: "user", content: [{ type: "text", text: "two" }] } }),
      JSON.stringify({ type: "assistant", uuid: a2Uuid, timestamp: u2.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      JSON.stringify({ type: "user", uuid: u3Uuid, timestamp: u3.timestamp, isSidechain: false, message: { role: "user", content: "three" } }),
      JSON.stringify({ type: "assistant", uuid: a3Uuid, timestamp: u3.timestamp, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
    ].join("\n") + "\n");

    saved.rewindHistory = {
      provider: "claude",
      nativeId: saved.nativeId,
      cwd: saved.cwd,
      account: saved.nativeAccountId ?? null,
      anchors: [{ messageId: `boundary:${u3.id}`, start: u3Uuid, end: a3Uuid }],
    };
    for (const m of saved.messages) delete m.rewind;
    await writeFile(file, JSON.stringify(saved));

    chat = await create({ CLAUDE_CONFIG_DIR: claudeCfg });
    await chat.getSession(id);
    await vi.waitFor(() => expect(chat.peekSession(id)?.messages[0]?.rewind).toBe("conversation"));
    const session = chat.peekSession(id)!;
    const users = session.messages.filter(m => m.role === "user");
    expect(users.map(m => m.rewind)).toEqual(["conversation", "conversation", "both", "conversation"]);

    // Rewinding the trailing cancelled turn uses conversation-only rewind + Undo.
    const cutCancelled = await chat.rewind(id, { messageId: users[3]!.id, revision: session.revision });
    expect(cutCancelled.messages).toHaveLength(6);
    expect(cutCancelled.undoRewind).toBeTruthy();

    // Undo and rewind a recovered historical turn (turn 2).
    const undone = await chat.rewind(id, { undoToken: cutCancelled.undoRewind!, revision: cutCancelled.revision });
    const cutTwo = await chat.rewind(id, { messageId: users[1]!.id, revision: undone.revision });
    expect(cutTwo.messages).toHaveLength(2);
    expect(cutTwo.undoRewind).toBeTruthy();
  } finally { await chat.dispose(); await rm(dir, { recursive: true, force: true }); }
});
