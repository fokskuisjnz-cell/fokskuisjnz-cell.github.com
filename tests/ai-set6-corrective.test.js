import test from "node:test";
import assert from "node:assert/strict";
import { createApprovalEngine, createMockApprovalStorage } from "../lib/ai-core/approval-engine.js";
import { createAuditLog, createMockAuditStorage } from "../lib/ai-core/audit-log.js";
import { createExecutor } from "../lib/ai-core/executor.js";
import { createPlan } from "../lib/ai-core/planner.js";
import { createToolRegistry } from "../lib/ai-core/tool-registry.js";

const binding = () => ({actorId:"actor-1",jobId:"job-1",action:"write",resourceType:"document",resourceId:"doc-1",taskId:"job-1:step-1"});
function fixture({append,authorizeApproval}={}) {
  const storage=createMockApprovalStorage();
  const auditLog={append:append||(async()=>{})};
  const engine=createApprovalEngine({mode:"test",storage,auditLog,clock:()=>1000,
    resolveActor:async()=>({id:"approver-1",active:true}),
    authorizeApproval:authorizeApproval||(async()=>true)});
  return {storage,engine,auditLog};
}

test("approval request is never usable when its required audit append fails",async()=>{
  const f=fixture({append:async()=>{throw Error("audit offline");}});
  await assert.rejects(()=>f.engine.requestApproval(binding()),/audit offline/);
  assert.equal(f.storage.list().length,0);
});

test("approval remains pending when approval-decision audit fails",async()=>{
  let calls=0;
  const f=fixture({append:async()=>{calls++;if(calls===2)throw Error("decision audit offline");}});
  const request=await f.engine.requestApproval(binding());
  await assert.rejects(()=>f.engine.approve(request.approvalId,"approver-session"),/decision audit offline/);
  assert.equal(f.engine.get(request.approvalId).status,"pending");
});

test("approval consumption does not become consumed when audit fails and can safely retry",async()=>{
  let failConsumption=true, calls=0;
  const f=fixture({append:async()=>{calls++;if(calls===3&&failConsumption)throw Error("consume audit offline");}});
  const request=await f.engine.requestApproval(binding());
  await f.engine.approve(request.approvalId,"approver-session");
  await assert.rejects(()=>f.engine.consumeApproval({approvalId:request.approvalId},binding()),/consume audit offline/);
  assert.equal(f.engine.get(request.approvalId).status,"approved");
  failConsumption=false;
  assert.equal(await f.engine.consumeApproval({approvalId:request.approvalId},binding()),true);
  assert.equal(f.engine.get(request.approvalId).status,"consumed");
  assert.equal(await f.engine.consumeApproval({approvalId:request.approvalId},binding()),false);
});

test("concurrent approval has one winner and audit failure cannot expose an approved state",async()=>{
  let release, entered=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture({append:async()=>{entered++;if(entered===2)await gate;}});
  const request=await f.engine.requestApproval(binding());
  const first=f.engine.approve(request.approvalId,"approver-session");
  while(entered<2) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.engine.get(request.approvalId),null);
  const second=await Promise.allSettled([f.engine.approve(request.approvalId,"approver-session")]);
  release();
  const firstResult=await Promise.allSettled([first]);
  assert.equal(firstResult[0].status,"fulfilled");
  assert.equal(second[0].status,"rejected");
  assert.equal(f.engine.get(request.approvalId).status,"approved");
});

test("concurrent consumption, replay and audit failure are single-use",async()=>{
  let release, consumeEntered=0, shouldBlock=false;
  const gate=new Promise(resolve=>{release=resolve;});
  const f=fixture({append:async event=>{if(event.type==="approval.consumed"&&shouldBlock){consumeEntered++;if(consumeEntered===1)await gate;}}});
  const request=await f.engine.requestApproval(binding());
  await f.engine.approve(request.approvalId,"approver-session");
  shouldBlock=true;
  const first=f.engine.consumeApproval({approvalId:request.approvalId},binding());
  while(consumeEntered<1) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await f.engine.consumeApproval({approvalId:request.approvalId},binding()),false);
  release();
  assert.equal(await first,true);
  assert.equal(await f.engine.consumeApproval({approvalId:request.approvalId},binding()),false);
});

test("audit redacts common API key formats even in generic and nested values",async()=>{
  const audit=createAuditLog({storage:createMockAuditStorage(),clock:()=>1234});
  const secrets=[
    "sk-"+"proj-"+"1234567890abcdefghijklmnop",
    "sk-"+"ant-api03-"+"1234567890abcdefghijklmnop",
    "AI"+"zaSyD1234567890abcdefghijklmnop",
    "gh"+"p_"+"1234567890abcdefghijklmnop",
    "github_"+"pat_"+"1234567890abcdefghijklmnop",
    "xo"+"xb-"+"1234567890-abcdefghijklmnop",
    "AK"+"IA1234567890ABCDEF",
    "Bearer "+"eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.signature",
  ];
  await audit.append({type:"redaction.test",details:{
    ordinaryField:secrets[0],
    nested:{payload:secrets[1],array:[secrets[2],{value:secrets[3]}]},
    metadata:secrets.slice(4),
    named:{apiKey:secrets[0],sessionToken:"sensitive"},
  }});
  const serialized=JSON.stringify(audit.list());
  for(const secret of secrets) assert.equal(serialized.includes(secret),false,secret);
  assert.equal(serialized.includes("sensitive"),false);
  assert.equal((await audit.verify()).valid,true);
});

test("successful handler side effect followed by audit failure is uncertain and cannot execute again",async()=>{
  const registry=createToolRegistry();
  registry.registerTool({name:"mock.write",description:"Mock write",inputSchema:{type:"object",properties:{resourceId:{type:"string"}},required:["resourceId"],additionalProperties:false},permission:"doc.write",riskLevel:"low",enabled:true});
  let handlerCalls=0;
  const auditLog={append:async event=>{if(event.type==="tool.call.completed")throw Error("audit unavailable after side effect");}};
  const executor=createExecutor({mode:"test",
    toolRegistry:registry,
    permissionEngine:{authorize:async()=>({decision:"allow",actorId:"actor-1",permission:"doc.write",riskLevel:"low",action:"write",resource:{type:"document",id:"doc-1"}})},
    handlers:new Map([["mock.write",async()=>{handlerCalls++;return {persisted:true};}]]),
    resolveAuthorization:async()=>({action:"write",resource:{type:"document",id:"doc-1"}}),
    auditLog,
  });
  const plan=createPlan({planId:"uncertain-job",goal:"write once",steps:[{id:"step-1",tool:"mock.write",input:{resourceId:"doc-1"}}]});
  const first=await executor.execute(plan,{identityProof:"ephemeral-proof",idempotencyKey:"stable-key"});
  assert.equal(first.status,"uncertain");
  assert.equal(first.error,"side_effect_succeeded_audit_failed");
  const replay=await executor.execute(plan,{identityProof:"ephemeral-proof",idempotencyKey:"stable-key"});
  assert.equal(replay.status,"uncertain");
  assert.equal(handlerCalls,1);
});
