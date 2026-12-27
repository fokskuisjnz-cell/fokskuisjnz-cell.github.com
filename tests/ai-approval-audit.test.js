import test from "node:test";
import assert from "node:assert/strict";
import { createPlan } from "../lib/ai-core/planner.js";
import { createToolRegistry } from "../lib/ai-core/tool-registry.js";
import { createPermissionEngine } from "../lib/ai-core/permission-engine.js";
import { createExecutor } from "../lib/ai-core/executor.js";
import { createRunManager, createMockRunStorage } from "../lib/ai-core/run-manager.js";
import { createApprovalEngine, createMockApprovalStorage } from "../lib/ai-core/approval-engine.js";
import { createAuditLog, createMockAuditStorage } from "../lib/ai-core/audit-log.js";

const binding = (overrides={}) => ({
  actorId:"actor-user",jobId:"job-approval",action:"write",
  resourceType:"document",resourceId:"doc-7",taskId:"job-approval:step-1",...overrides,
});
function approvalFixture({clock=()=>1000,authorizeApproval,storage=createMockApprovalStorage(),auditLog}={}) {
  const engine=createApprovalEngine({mode:"test",storage,clock,auditLog,
    resolveActor:async proof=>proof==="approver-session"?{id:"approver-1",active:true}:{id:"actor-user",active:true},
    authorizeApproval:authorizeApproval|| (async({approverId,approval})=>approverId==="approver-1"&&approval.actorId==="actor-user")});
  return {engine,storage};
}
test("approval binds actor, job, action, resource type, resource ID and task",async()=>{
  const {engine}=approvalFixture();
  const request=await engine.requestApproval(binding());
  assert.equal(request.status,"pending");
  const approved=await engine.approve(request.approvalId,"approver-session");
  assert.equal(approved.status,"approved");
  assert.equal(await engine.consumeApproval({approvalId:request.approvalId},binding()),true);
  for(const changed of [
    {actorId:"other"},{jobId:"other-job"},{action:"delete"},{resourceType:"account"},
    {resourceId:"other-doc"},{taskId:"other-task"},
  ]) {
    const f=approvalFixture();
    const item=await f.engine.requestApproval(binding());
    await f.engine.approve(item.approvalId,"approver-session");
    assert.equal(await f.engine.consumeApproval({approvalId:item.approvalId},binding(changed)),false);
  }
});
test("approval rejects unauthorized approvers and resolver failures",async()=>{
  const {engine}=approvalFixture({authorizeApproval:async()=>false});
  const item=await engine.requestApproval(binding());
  await assert.rejects(()=>engine.approve(item.approvalId,"approver-session"),/approval_forbidden/);
  const broken=createApprovalEngine({mode:"test",storage:createMockApprovalStorage(),resolveActor:async()=>{throw Error("offline");},authorizeApproval:async()=>true});
  await assert.rejects(()=>broken.approve("approval-1","bad"),/unauthorized/);
});
test("approval expiry is enforced at approval and consumption",async()=>{
  let now=1000;const {engine}=approvalFixture({clock:()=>now});
  const item=await engine.requestApproval({...binding(),ttlMs:1000});
  now=2001;
  await assert.rejects(()=>engine.approve(item.approvalId,"approver-session"),/expired/);
  assert.equal(await engine.consumeApproval({approvalId:item.approvalId},binding()),false);
});
test("concurrent approval and concurrent consumption are single-use",async()=>{
  let release;let entered=0;let wake;
  const barrier=new Promise(resolve=>{wake=resolve;});
  const f=approvalFixture({authorizeApproval:async()=>{entered++;if(entered===2)wake();await barrier;return true;}});
  const item=await f.engine.requestApproval(binding());
  const approvals=await Promise.allSettled([
    f.engine.approve(item.approvalId,"approver-session"),
    f.engine.approve(item.approvalId,"approver-session"),
  ]);
  assert.equal(approvals.filter(x=>x.status==="fulfilled").length,1);
  const consumed=await Promise.all([
    f.engine.consumeApproval({approvalId:item.approvalId},binding()),
    f.engine.consumeApproval({approvalId:item.approvalId},binding()),
  ]);
  assert.equal(consumed.filter(Boolean).length,1);
  assert.equal(await f.engine.consumeApproval({approvalId:item.approvalId},binding()),false);
});
test("audit log is append-only, hash chained, tamper evident and redacts credentials",async()=>{
  const storage=createMockAuditStorage(),audit=createAuditLog({storage,clock:()=>1234});
  await Promise.all([
    audit.append({type:"permission.decision",actorId:"actor-user",decision:"allow",details:{password:"do-not-store",sessionToken:"raw-session"}}),
    audit.append({type:"tool.call.started",actorId:"actor-user",jobId:"job-1",details:{tool:"mock.write"}}),
  ]);
  assert.equal((await audit.verify()).valid,true);
  const serialized=JSON.stringify(audit.list());
  assert.equal(serialized.includes("do-not-store"),false);
  assert.equal(serialized.includes("raw-session"),false);
  const tampered=createAuditLog({storage:{
    append:event=>storage.append(event),
    list:()=>{const rows=storage.list();if(rows[0])rows[0].decision="tampered";return rows;},
  },clock:()=>1234});
  assert.equal((await tampered.verify()).valid,false);
});
test("approval required pauses Run Manager and resumes only with approved bound proof",async()=>{
  const audit=createAuditLog({storage:createMockAuditStorage()});
  const approvals=createApprovalEngine({mode:"test",storage:createMockApprovalStorage(),auditLog:audit,
    resolveActor:async proof=>proof==="approver-session"?{id:"approver-1",active:true}:{id:"actor-user",active:true},
    authorizeApproval:async({approverId,approval})=>approverId==="approver-1"&&approval.actorId==="actor-user"});
  const registry=createToolRegistry();
  registry.registerTool({name:"mock.write",description:"Mock write",inputSchema:{type:"object",properties:{resourceId:{type:"string"}},required:["resourceId"],additionalProperties:false},permission:"doc.write",riskLevel:"high",enabled:true});
  let handlerCalls=0;
  const permission=createPermissionEngine({mode:"test",
    resolveActor:async()=>({id:"actor-user",active:true,permissions:["doc.write"]}),
    resolveResource:async({resource})=>({exists:true,allowed:true,resource,ownerId:"actor-user"}),
    consumeApproval:(proof,context)=>approvals.consumeApproval(proof,context),
    auditLog:audit,
    policies:[{action:"write",resourceType:"document",permission:"doc.write",riskLevel:"high",approvalRequired:true}],
  });
  const executor=createExecutor({mode:"test",toolRegistry:registry,permissionEngine:permission,approvalEngine:approvals,auditLog:audit,
    handlers:new Map([["mock.write",async()=>{handlerCalls++;return {written:true};}]]),
    resolveAuthorization:async({input})=>({action:"write",resource:{type:"document",id:input.resourceId}})});
  const manager=createRunManager({mode:"test",storage:createMockRunStorage(),executor,workerId:"mock-worker",
    resolveActor:async proof=>({id:proof==="user-session"?"actor-user":"other-actor",active:true}),
    authorizeTransition:async({actorId,job})=>!job||job.actorId===actorId,auditLog:audit});
  await manager.create({jobId:"job-approval",idempotencyKey:"idem-1",identityProof:"user-session",
    plan:createPlan({goal:"write mock document",steps:[{id:"step-1",tool:"mock.write",input:{resourceId:"doc-7"}}]})});
  const paused=await manager.start("job-approval","user-session");
  assert.equal(paused.status,"paused");
  assert.equal(paused.pendingApproval,true);
  assert.equal(handlerCalls,0);
  const executorJob=executor.getJob("job-approval");
  const approvalId=executorJob.approvalRequest.approvalId;
  const rejected=await manager.resume("job-approval","user-session",{approvalId:"forged"});
  assert.equal(rejected.status,"paused");
  assert.equal(handlerCalls,0);
  await approvals.approve(approvalId,"approver-session");
  const completed=await manager.resume("job-approval","user-session",{approvalId});
  assert.equal(completed.status,"completed");
  assert.equal(handlerCalls,1);
  const eventTypes=audit.list().map(e=>e.type);
  assert.ok(eventTypes.includes("job.create.requested"));
  assert.ok(eventTypes.includes("job.started"));
  assert.ok(eventTypes.includes("permission.decision"));
  assert.ok(eventTypes.includes("approval.requested"));
  assert.ok(eventTypes.includes("approval.decision"));
  assert.ok(eventTypes.includes("approval.consumed"));
  assert.ok(eventTypes.includes("tool.call.started"));
  assert.ok(eventTypes.includes("tool.call.completed"));
  assert.equal((await audit.verify()).valid,true);
});
test("audit failure prevents handler side effects",async()=>{
  const registry=createToolRegistry();
  registry.registerTool({name:"mock.write",description:"Mock write",inputSchema:{type:"object",properties:{resourceId:{type:"string"}},required:["resourceId"]},permission:"doc.write",riskLevel:"low",enabled:true});
  let calls=0;
  const auditLog={append:async()=>{throw Error("audit storage offline");}};
  const permission=createPermissionEngine({mode:"test",resolveActor:async()=>({id:"actor-user",active:true,permissions:["doc.write"]}),
    resolveResource:async({resource})=>({exists:true,allowed:true,resource,ownerId:"actor-user"}),
    auditLog,policies:[{action:"write",resourceType:"document",permission:"doc.write",riskLevel:"low"}]});
  const executor=createExecutor({mode:"test",toolRegistry:registry,permissionEngine:permission,auditLog,
    handlers:new Map([["mock.write",async()=>{calls++;}]]),
    resolveAuthorization:async()=>({action:"write",resource:{type:"document",id:"doc-7"}})});
  const result=await executor.execute(createPlan({planId:"audit-fail",goal:"test",steps:[{id:"step-1",tool:"mock.write",input:{resourceId:"doc-7"}}]}),{identityProof:"ephemeral-session"});
  assert.equal(result.status,"failed");
  assert.equal(result.error,"permission_engine_error");
  assert.equal(calls,0);
});
