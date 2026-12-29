// A real stdio peer for the pinned Muse SDK. No installed CLI or account needed.
export const museFixture = String.raw`
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.argv[2] !== "serve") process.exit(2);
appendFileSync(process.argv[1]+".opened", process.pid+"\n");
const sessionId = "01947516-d320-7000-8000-000000000001";
const turnId = "01947516-d320-7000-8000-000000000002";
let cursor = 0, prefix, prompt;
const send = obj => console.log(JSON.stringify({jsonrpc:"2.0", ...obj}));
const event = (method, data) => send({method, params:{sessionId, turnId, viewCursor:String(++cursor), ...data}});
const finish = terminal => event("turn/completed", {terminal});
function answer(text) {
  const item = {itemId:"answer", turnId, kind:"agentMessage", revision:1, status:"inProgress", text:""};
  event("item/started",{item});
  event("item/delta",{itemId:item.itemId,delta:text});
  if (prompt === "hang") return;
  event("item/completed",{item:{...item,text,status:"completed",revision:2}});
  finish(prompt === "fail" ? "failed" : "completed");
}
for await (const line of createInterface({ input:process.stdin })) {
  const {method,id,params:p} = JSON.parse(line);
  if (!method) continue;
  const reply = result => send({id,result});
  if (method === "initialize") reply({schema:{version:1,fingerprint:"fixture"},grantedCapabilities:[],sessionDurability:"durable",serverInfo:{name:"muse",version:"1.5.5"}});
  else if (method === "model/list") reply({models:[{modelId:"test-model",displayLabel:"Test",isDefault:true,defaultReasoningEffort:"high",reasoningEffortVariants:[{tier:"high",description:"Think Deeply"}]}]});
  else if (method === "session/start" || method === "session/resume") {
    if (p.modelId !== "test-model") process.exit(3);
    if (method === "session/start" && (p.approvalMode !== "promptUnmatched" || !p.workspaceRoot)) process.exit(4);
    if (method === "session/resume" && p.sessionId !== sessionId) process.exit(5);
    prefix = method === "session/start" ? "new " : "resumed ";
    reply({session:{sessionId,activeTurnId:process.env.MUSE_BUSY ? turnId : null},viewCursor:"0",history:{items:[],mode:"full"},pendingRequests:[]});
  } else if (method === "session/setApprovalMode") {
    if (p.mode !== "promptUnmatched") process.exit(6);
    reply({commandId:p.commandId,status:"accepted",effectiveMode:{mode:p.mode}});
  } else if (method === "session/compact") {
    reply({commandId:p.commandId,status:"accepted"});
    event("item/completed",{item:{itemId:"compact",kind:"compaction",commandId:p.commandId,status:"completed",outcome:"compacted",revision:1,turnId:null}});
  } else if (method === "turn/start") {
    event("session/contextUsage",{usedTokens:125,windowTokens:5000,pressure:"low"});
    if (p.input[0].text === "check effort" && p.reasoningEffort !== "high") process.exit(9);
    prompt = p.input[0].text;
    reply({commandId:p.commandId,turnId,startedNewTurn:true,disposition:"started",status:"accepted"});
    event("turn/started",{commandId:p.commandId});
    const tool = {itemId:"tool1",kind:"toolCall",tool:"fixture-tool",turnId,revision:1,status:"inProgress"};
    event("item/started",{item:tool});
    event("item/completed",{item:{...tool,revision:2,status:"completed"}});
    if (prompt === "permission" || prompt === "unsafe") {
      const params = {approvalId:"a",itemId:"tool",toolName:"shell",rawArgs:'{"command":"echo hi"}',
        currentRequirementId:{sourceIndex:0},subject:{kind:"shell"},availableChoices:[
          {choiceId:"persistent",decision:"approved",scope:"localPersistent"},
          {choiceId:"yes",decision:"approved",scope:"once"},{choiceId:"no",decision:"denied",scope:"once"}]};
      if (prompt === "unsafe") params.availableChoices.length = 1;
      event("approval/requested",params);
    } else answer(prefix + prompt);
  } else if (method === "approval/decide") {
    reply({commandId:p.commandId,status:"accepted"});
    answer("decision " + p.choiceId);
  } else if (method === "turn/cancel") {
    if (process.env.MUSE_IGNORE_CANCEL) continue;
    reply({commandId:p.commandId,status:"accepted"});
    finish("cancelled");
  } else if (method === "host/shutdown") {
    reply({});
    break;
  } else if (id != null) send({id,error:{code:-32601,message:method}});
}
appendFileSync(process.argv[1]+".closed",process.pid+"\n");
`;
