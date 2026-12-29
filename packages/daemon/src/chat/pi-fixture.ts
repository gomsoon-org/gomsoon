export const piFixture = `
import {createInterface} from "node:readline";
import {readFileSync} from "node:fs";
const send = msg => console.log(JSON.stringify(msg));
const model = {provider:"local",id:"test-model",name:"Test",reasoning:true,input:["image"],thinkingLevelMap:{minimal:null}};
const other = {...model,id:"second",name:"Second"};
let active=model;
const resumed = process.argv.includes("--session");
const gate = process.argv.indexOf("--extension");
if (gate > 0 && !process.env.NO_GATE) {
 const source = readFileSync(process.argv[gate+1],"utf8");
 const hooks = {};
 const mod = await import("data:text/javascript,"+encodeURIComponent(source));
 mod.default({on:(event,fn)=>hooks[event]=fn});
 globalThis.hooks=hooks;
 await hooks.session_start({}, {ui:{notify:message=>send({type:"extension_ui_request",method:"notify",message})}});
}
const delta = delta=>send({type:"message_update",assistantMessageEvent:{type:"text_delta",delta}});
function finish(failed=false) {
 send({type:"message_end",message:{role:"assistant",stopReason:failed?"error":"stop"}});
 send({type:"agent_settled",aborted:false});
}
let resolve,level="off";
for await(const line of createInterface({input:process.stdin})){
 const q=JSON.parse(line);
 const reply=data=>send({id:q.id,type:"response",command:q.type,success:true,data});
 switch(q.type){
 case "get_state":reply({sessionId:"00000000-0000-4000-8000-000000000000",model:active,thinkingLevel:level});break;
 case "get_available_models":reply({models:process.env.NO_MODELS?[]:[model,other]});break;
 case "set_model":if(q.provider!=="local"||q.modelId!==other.id)process.exit(2);active=other;reply(other);break;
 case "set_thinking_level":level=q.level;reply({});break;
 case "get_session_stats":if(process.env.NO_STATS)process.exit(1);reply({contextUsage:{tokens:45,contextWindow:5000}});break;
 case "compact": reply({});break;
 case "prompt":
 if(["again","follow-up"].includes(q.message) && (active!==other || level!=="high")) process.exit(3);
 if(q.message==="image" && q.images?.[0]?.data!=="AA==") process.exit(4);
 if(q.message==="early")delta("early ");
 reply({disposition:"started"});
 if(q.message==="permission"){
  send({type:"tool_execution_start",toolCallId:"a",toolName:"fixture-tool"});
  hooks.tool_call({toolName:"fixture-tool",input:{command:"echo hi"}},{ui:{confirm:(title,message)=>new Promise(r=>{
   resolve=r;send({type:"extension_ui_request",id:"test",method:"confirm",title,message});
  })}}).then(result=>{delta("decision "+(result?.block?"no":"yes"));finish()});
 }else{
  delta((resumed?"resumed ":"new ")+q.message);
  if(q.message!=="hang")finish(q.message==="fail");
 }
 break;
 case "extension_ui_response":resolve(q.confirmed);break;
 case "abort":process.exit(0);
 }
}
`;
