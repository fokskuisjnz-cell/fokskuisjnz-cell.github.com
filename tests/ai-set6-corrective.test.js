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


import { createTrustedAuditLog } from "../lib/ai-core/audit-log.js";
import { createRunManager, createMockRunStorage } from "../lib/ai-core/run-manager.js";

function trustedAuditFixture() {
  let ready=true, failAppend=false;
  const events=[];
  const storage={kind:"production",async healthCheck(){return ready;},
    append(event){if(failAppend)throw Error("audit_write_failed");if(event.sequence!==events.length+1)throw Error("sequence_conflict");if(event.previousHash!==(events.length?events.at(-1).hash:"GENESIS"))throw Error("chain_conflict");events.push(structuredClone(event));return structuredClone(event);},
    list(){return structuredClone(events);}};
  return {audit:createTrustedAuditLog({storage,clock:()=>1000}),setReady(v){ready=v;},setFailAppend(v){failAppend=v;},events};
}
const approvalBinding={actorId:"actor-1",jobId:"job-approval",action:"write",resourceType:"document",resourceId:"doc-1",taskId:"job-approval:step-1"};
function executionFixture(auditLog) {
  const registry=createToolRegistry();
  registry.registerTool({name:"mock.write",description:"Mock side effect",inputSchema:{type:"object",properties:{resourceId:{type:"string"}},required:["resourceId"],additionalProperties:false},permission:"doc.write",riskLevel:"low",enabled:true});
  let calls=0;
  const executor=createExecutor({mode:"execution",toolRegistry:registry,
    permissionEngine:{authorize:async()=>({decision:"allow",actorId:"actor-1",permission:"doc.write",riskLevel:"low",action:"write",resource:{type:"document",id:"doc-1"}})},
    handlers:new Map([["mock.write",async()=>{calls++;return {ok:true};}]]),
    resolveAuthorization:async()=>({action:"write",resource:{type:"document",id:"doc-1"}}),auditLog});
  const plan=createPlan({planId:"job-exec",goal:"mock side effect",steps:[{id:"step-1",tool:"mock.write",input:{resourceId:"doc-1"}}]});
  return {executor,plan,calls:()=>calls};
}
function executionApproval(auditLog) {
  return createApprovalEngine({mode:"execution",storage:createMockApprovalStorage(),auditLog,
    resolveActor:async()=>({id:"approver-1",active:true}),authorizeApproval:async()=>true,clock:()=>1000});
}

test("Execution Mode rejects missing or untrusted Audit Adapters",()=>{
  assert.throws(()=>createExecutor({}),/Trusted Audit Adapter/);
  assert.throws(()=>executionApproval(null),/Trusted Audit Adapter/);
  assert.throws(()=>executionApproval({append:async()=>{}}),/Trusted Audit Adapter/);
  assert.throws(()=>createTrustedAuditLog({storage:createMockAuditStorage()}),/production Audit Storage/);
});

test("Execution Mode fails closed on Audit readiness failure before Handler",async()=>{
  const f=trustedAuditFixture();f.setReady(false);
  const {executor,plan,calls}=executionFixture(f.audit);
  const result=await executor.execute(plan,{identityProof:"trusted-session"});
  assert.equal(result.status,"failed");assert.equal(result.error,"trusted_audit_unavailable");
  assert.equal(calls(),0);assert.equal(f.events.length,0);
});

test("Execution Mode fails closed on Audit append failure before Handler",async()=>{
  const f=trustedAuditFixture();f.setFailAppend(true);
  const {executor,plan,calls}=executionFixture(f.audit);
  const result=await executor.execute(plan,{identityProof:"trusted-session"});
  assert.equal(result.status,"failed");assert.equal(calls(),0);
});

test("Approval approve and consume require a healthy Trusted Audit Adapter",async()=>{
  const f=trustedAuditFixture(),engine=executionApproval(f.audit);
  const request=await engine.requestApproval(approvalBinding);
  f.setFailAppend(true);
  await assert.rejects(()=>engine.approve(request.approvalId,"approver-proof"),/audit_write_failed/);
  assert.equal(engine.get(request.approvalId).status,"pending");
  f.setFailAppend(false);
  f.setReady(false);
  await assert.rejects(()=>engine.approve(request.approvalId,"approver-proof"),/trusted_audit_unavailable/);
  assert.equal(engine.get(request.approvalId).status,"pending");
  f.setReady(true);await engine.approve(request.approvalId,"approver-proof");
  f.setFailAppend(true);
  await assert.rejects(()=>engine.consumeApproval({approvalId:request.approvalId},approvalBinding),/audit_write_failed/);
  assert.equal(engine.get(request.approvalId).status,"approved");
  f.setFailAppend(false);
  f.setReady(false);
  await assert.rejects(()=>engine.consumeApproval({approvalId:request.approvalId},approvalBinding),/trusted_audit_unavailable/);
  assert.equal(engine.get(request.approvalId).status,"approved");
});

test("Mock/Test Mode remains explicit and supports unit-test execution",async()=>{
  const registry=createToolRegistry();
  registry.registerTool({name:"mock.write",description:"Mock",inputSchema:{type:"object",properties:{resourceId:{type:"string"}},required:["resourceId"]},permission:"doc.write",riskLevel:"low",enabled:true});
  let calls=0;
  const executor=createExecutor({mode:"test",toolRegistry:registry,
    permissionEngine:{authorize:async()=>({decision:"allow",actorId:"actor-1",permission:"doc.write",riskLevel:"low",action:"write",resource:{type:"document",id:"doc-1"}})},
    handlers:new Map([["mock.write",async()=>{calls++;}]]),
    resolveAuthorization:async()=>({action:"write",resource:{type:"document",id:"doc-1"}})});
  const plan=createPlan({planId:"test-mode",goal:"mock",steps:[{id:"step-1",tool:"mock.write",input:{resourceId:"doc-1"}}]});
  assert.equal((await executor.execute(plan,{identityProof:"test-session"})).status,"completed");
  assert.equal(calls,1);
  const approvals=createApprovalEngine({mode:"test",storage:createMockApprovalStorage(),
    resolveActor:async()=>({id:"approver",active:true}),authorizeApproval:async()=>true});
  const item=await approvals.requestApproval(approvalBinding);
  assert.equal((await approvals.approve(item.approvalId,"proof")).status,"approved");
});

test("uncertain is terminal and cannot be retried or executed again by Run Manager",async()=>{
  let calls=0;
  const executor={async execute(plan){calls++;return {jobId:plan.planId,status:"uncertain",error:"side_effect_succeeded_audit_failed"};},
    async resume(){throw Error("uncertain job must not resume");},cancel(){return {cancelled:false};},getJob(){return null;}};
  const manager=createRunManager({mode:"test",storage:createMockRunStorage(),executor,workerId:"uncertain-worker",
    resolveActor:async()=>({id:"actor-1",active:true}),authorizeTransition:async()=>true,retrySafetyResolver:async()=>true});
  await manager.create({jobId:"uncertain-job",idempotencyKey:"uncertain-key",identityProof:"proof",
    plan:{goal:"uncertain side effect",steps:[{id:"step-1",tool:"mock.write",input:{}}]}});
  const started=await manager.start("uncertain-job","proof");
  assert.equal(started.status,"uncertain");
  await assert.rejects(()=>manager.retry("uncertain-job","proof"),/retry_limit_or_state/);
  await assert.rejects(()=>manager.resume("uncertain-job","proof"),/job_not_paused/);
  assert.equal((await manager.start("uncertain-job","proof")).status,"uncertain");
  assert.equal(calls,1);
});


test("Run Manager Execution Mode rejects missing and untrusted Audit Adapters",()=>{
 const base={storage:createMockRunStorage(),executor:{execute:async()=>({status:"completed"}),resume:async()=>({status:"completed"}),cancel(){},getJob(){return null;}},workerId:"run-worker",resolveActor:async()=>({id:"actor-1",active:true}),authorizeTransition:async()=>true};
 assert.throws(()=>createRunManager(base),/Trusted Audit Adapter/);
 assert.throws(()=>createRunManager({...base,auditLog:{append:async()=>{}}}),/Trusted Audit Adapter/);
});

test("Run Manager fails closed on Audit readiness and append failures before create or start",async()=>{
 const f=trustedAuditFixture();
 const storage=createMockRunStorage();let executions=0;
 const executor={async execute(){executions++;return {status:"completed"};},async resume(){return {status:"completed"};},cancel(){},getJob(){return null;}};
 const manager=createRunManager({mode:"test",storage,executor,workerId:"run-worker",auditLog:f.audit,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeTransition:async()=>true});
 f.setReady(false);
 await assert.rejects(()=>manager.create({jobId:"run-create-ready",idempotencyKey:"key-ready",plan:{goal:"run",steps:[{id:"s1",tool:"mock.read",input:{}}]},identityProof:"proof"}),/trusted_audit_unavailable/);
 assert.equal(storage.get("run-create-ready"),null);
 f.setReady(true);f.setFailAppend(true);
 await assert.rejects(()=>manager.create({jobId:"run-create-append",idempotencyKey:"key-append",plan:{goal:"run",steps:[{id:"s1",tool:"mock.read",input:{}}]},identityProof:"proof"}),/audit_write_failed/g);
 assert.equal(storage.get("run-create-append"),null);
 f.setFailAppend(false);
 await manager.create({jobId:"run-start-audit",idempotencyKey:"key-start",plan:{goal:"run",steps:[{id:"s1",tool:"mock.read",input:{}}]},identityProof:"proof"});
 f.setFailAppend(true);
 await assert.rejects(()=>manager.start("run-start-audit","proof"),/audit_write_failed/);
 assert.equal(storage.get("run-start-audit").status,"queued");
 assert.equal(executions,0);
});

test("Run Manager explicit Mock/Test Mode continues to operate without a Trusted Audit Adapter",async()=>{
 const manager=createRunManager({mode:"test",storage:createMockRunStorage(),workerId:"run-test",
  executor:{async execute(){return {status:"completed"};},async resume(){return {status:"completed"};},cancel(){},getJob(){return null;}},
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeTransition:async()=>true});
 const created=await manager.create({jobId:"run-test-job",idempotencyKey:"run-test-key",plan:{goal:"test",steps:[{id:"s1",tool:"mock.read",input:{}}]},identityProof:"proof"});
 assert.equal(created.job.status,"queued");
 assert.equal((await manager.start("run-test-job","proof")).status,"completed");
});
