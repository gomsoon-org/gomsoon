import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// An isolated ACP process per turn. Reject any launch without explicit tool approval.
export async function installOmp(root: string) {
  await writeFile(join(root, "omp"), `#!${process.execPath}
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
if (process.argv.slice(2).join(" ") !== "acp --approval-mode always-ask") process.exit(2);
let sessionId, resumed, pending;
const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
const chunk = text => send({method:"session/update", params:{sessionId, update:{
  sessionUpdate:"agent_message_chunk", content:{type:"text",text}
}}});
const finish = (id, stopReason="end_turn") => send({id,result:{stopReason}});
const modes = {currentModeId:"default",availableModes:[{id:"default"},{id:"plan"}]};
const configOptions = [
  {id:"model",category:"model",name:"Model",type:"select",currentValue:"mock/a",
    options:[{value:"mock/a",name:"Model A"},{value:"mock/b",name:"Model B"}]},
  {id:"thinking",category:"thought_level",name:"Thinking",type:"select",currentValue:"off",
    options:[{value:"off",name:"Off"},{value:"high",name:"High"}]}
];
createInterface({input:process.stdin}).on("line",line=>{
  appendFileSync(${JSON.stringify(join(root, "omp.ndjson"))},line+"\\n");
  const {id,method,params,result}=JSON.parse(line);
  const reply = result => send({id,result});
  const fail = message => send({id,error:{code:-32602,message}});
  if(method==="initialize") return reply({protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}});
  if(method==="session/new" || method==="session/load"){
    resumed = method==="session/load";
    sessionId = params.sessionId ?? "omp-"+process.pid;
    if(resumed && !sessionId.startsWith("omp-")) return fail("Wrong session");
    reply({sessionId,modes,configOptions});
    return send({method:"session/update", params:{sessionId,update:{
      sessionUpdate:"available_commands_update",availableCommands:[{name:"compact",description:"Compact the conversation"}]
    }}});
  }
  if(method==="session/set_mode") return params.modeId==="default" ? reply({}) : fail("Wrong mode");
  if(method==="session/set_config_option"){
    const opt=configOptions.find(o=>o.id===params.configId);
    if(!opt?.options.some(o=>o.value===params.value)) return fail("Unsupported value");
    opt.currentValue=params.value;
    return reply({configOptions});
  }
  if(method==="session/cancel") return finish(pending,"cancelled");
  if(id==="grant"){
    chunk(result.outcome.optionId==="yes"?"approved":"rejected");
    return finish(pending);
  }
  if(method!=="session/prompt") return fail("Unknown method");
  pending=id;
  const text=params.prompt.at(-1).text;
  if(text==="lose connection") process.exit(4);
  if(text==="no credits") return fail("No credits");
  if(text==="run a command") return send({id:"grant",method:"session/request_permission",params:{
    sessionId,toolCall:{toolCallId:"cmd",title:"Shell",kind:"execute"},
    options:[{kind:"allow_once",name:"Allow",optionId:"yes"},{kind:"reject_once",name:"Deny",optionId:"no"}]
  }});
  chunk(resumed?"resumed ":"new ");
  if(text==="wait") return;
  chunk(text);
  send({method:"session/update", params:{sessionId,update:{sessionUpdate:"usage_update",used:900,size:32768}}});
  finish(id);
});
`, { mode: 0o755 });
  return { env: { HOME: root, PATH: root } };
}
