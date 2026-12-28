import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
  fs.writeFileSync('last',m.params.lastTurnId);reply({thread:{id:'fork'}});
 }
 if(m.method==='thread/turns/list') reply({data:[{id:fs.readFileSync('last','utf8')}]});
 if(m.method==='turn/start'){
  if(fs.existsSync('fail-turn')) process.exit(1);
  const id=crypto.randomUUID();reply({turn:{id}});
  say({method:'turn/completed',params:{turn:{id,status:'completed'}}});
 }
});`, {mode:0o755});
  const create = () => ChatRuntimeManager.create({
    homeDir: join(dir,"home"), getConfig:()=>DaemonConfigSchema.parse({providers:{[provider]:{command}}}),
    resolveWorkspace: id=>({id,cwd:dir,name:"test",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}),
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
      expect(usersAfterThree.map(m => m.rewind)).toEqual([expected, undefined, undefined]);

      await chat.sendTurn(id, { prompt: "four" });
      await chat.waitForIdle(id);

      // Survives daemon restart as well.
      await chat.dispose();
      chat = await create();
      const afterFour = chat.peekSession(id)!;
      const usersAfterFour = afterFour.messages.filter(m => m.role === "user");
      expect(usersAfterFour.map(m => m.rewind)).toEqual([expected, undefined, undefined, expected]);

      // Rewinding to turn 4 keeps turns 1-3 and keeps turn 1 rewindable.
      const cutFour = await chat.rewind(id, { messageId: usersAfterFour[3]!.id, revision: afterFour.revision });
      const usersAfterCutFour = cutFour.messages.filter(m => m.role === "user");
      expect(usersAfterCutFour.map(m => m.text)).toEqual(["one", "two", "three"]);
      expect(usersAfterCutFour.map(m => m.rewind)).toEqual([expected, undefined, undefined]);

      // Rewinding to turn 1 still works cleanly.
      const cutOne = await chat.rewind(id, { messageId: usersAfterCutFour[0]!.id, revision: cutFour.revision });
      expect(cutOne.messages).toEqual([]);
    } finally { await chat.dispose();await rm(dir,{recursive:true,force:true}); }
  });
}
