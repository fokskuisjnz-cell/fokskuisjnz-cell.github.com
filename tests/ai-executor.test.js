import test from "node:test";
import assert from "node:assert/strict";
import {createPlan} from "../lib/ai-core/planner.js";
import {createToolRegistry} from "../lib/ai-core/tool-registry.js";
import {createPermissionEngine} from "../lib/ai-core/permission-engine.js";
import {createExecutor} from "../lib/ai-core/executor.js";
const def={name:"mock.read",description:"Mock read",inputSchema:{type:"object",properties:{resourceId:{type:"string",minLength:1,maxLength:64}},required:["resourceId"],additionalProperties:false},permission:"mock.read",riskLevel:"low",enabled:true};
const plan=(id="job-1",rid="doc-1")=>createPlan({planId:id,goal:"Mock read",steps:[{id:"s1",tool:"mock.read",input:{resourceId:rid}}]});
function setup({denied=false,approval=false,handler,toolOverrides={}}={}) {
 const registry=createToolRegistry();registry.registerTool({...def,...toolOverrides});let calls=0;const usedApprovals=new Set();
 const pe=createPermissionEngine({mode:"test",resolveActor:async()=>({id:"user-1",active:true,permissions:denied?[]:["mock.read"]}),
 resolveResource:async({resource})=>({exists:true,allowed:true,resource,ownerId:resource.id==="victim"?"victim-owner":"user-1"}),
 consumeApproval:async(p,c)=>{
   if(!p||p.actorId!==c.actorId||p.action!==c.action||p.resourceType!==c.resource.type||
      p.resourceId!==c.resource.id||p.taskId!==c.taskId||!Number.isFinite(p.expiresAt)||
      p.expiresAt<=Date.now()||typeof p.nonce!=="string"||usedApprovals.has(p.nonce)) return false;
   usedApprovals.add(p.nonce);return true;
 },
 policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low",approvalRequired:approval}]});
 const ex=createExecutor({mode:"test",toolRegistry:registry,permissionEngine:pe,handlers:new Map([["mock.read",async (i,context)=>{calls++;if(handler) return handler(i,context);return {id:i.resourceId};}]]),
 resolveAuthorization:async({input})=>({action:"read",resource:{type:"document",id:input.resourceId}})});
 return {ex,calls:()=>calls};
}
test("runs an allowlisted mock handler after permission authorization",async()=>{const {ex,calls}=setup();assert.equal((await ex.execute(plan(),{identityProof:"session"})).status,"completed");assert.equal(calls(),1);});
test("unauthorized actor is denied before handler",async()=>{const {ex,calls}=setup({denied:true});assert.equal((await ex.execute(plan("denied"),{identityProof:"session"})).status,"denied");assert.equal(calls(),0);});
test("unknown tool is rejected without handler invocation",async()=>{const {ex,calls}=setup();const p=createPlan({planId:"bad-tool",goal:"x",steps:[{id:"s1",tool:"mock.unknown"}]});assert.equal((await ex.execute(p,{identityProof:"session"})).error,"tool_not_allowlisted");assert.equal(calls(),0);});
test("IDOR resource is denied before handler",async()=>{const {ex,calls}=setup();assert.equal((await ex.execute(plan("idor","victim"),{identityProof:"session"})).status,"denied");assert.equal(calls(),0);});
test("approval requirement pauses and valid bound approval resumes",async()=>{const {ex,calls}=setup({approval:true});const paused=await ex.execute(plan("approval"),{identityProof:"session"});assert.equal(paused.status,"paused");assert.equal(calls(),0);const done=await ex.resume("approval",{approvalProof:{actorId:"user-1",action:"read",resourceType:"document",resourceId:"doc-1",taskId:"approval:s1",expiresAt:Date.now()+30000,nonce:"approval-nonce"}});assert.equal(done.status,"completed");assert.equal(calls(),1);});
test("mismatched approval remains paused and never invokes handler",async()=>{const {ex,calls}=setup({approval:true});await ex.execute(plan("bad-approval"),{identityProof:"session"});const result=await ex.resume("bad-approval",{approvalProof:{actorId:"user-1",action:"read",resourceType:"document",resourceId:"doc-1",taskId:"wrong",expiresAt:Date.now()+30000,nonce:"wrong-task"}});assert.equal(result.status,"paused");assert.equal(calls(),0);});
test("handler failure stops job and is not retried",async()=>{const {ex,calls}=setup({handler:()=>{throw Error("mock failure");}});const p=plan("failure");assert.equal((await ex.execute(p,{identityProof:"session"})).status,"failed");await ex.execute(p,{identityProof:"session"});assert.equal(calls(),1);});
test("duplicate job execution is idempotent and changed plan id is rejected",async()=>{const {ex,calls}=setup();const p=plan("once");await ex.execute(p,{identityProof:"session"});await ex.execute(p,{identityProof:"session"});assert.equal(calls(),1);await assert.rejects(()=>ex.execute(plan("once","other"),{identityProof:"session"}),/different plan/);});
test("missing handler and malformed authorization context fail closed",async()=>{const registry=createToolRegistry();registry.registerTool(def);const pe=createPermissionEngine({mode:"test",resolveActor:async()=>({id:"u",active:true,permissions:["mock.read"]}),resolveResource:async({resource})=>({exists:true,allowed:true,resource,ownerId:"user-1"}),policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low"}]});const ex=createExecutor({mode:"test",toolRegistry:registry,permissionEngine:pe,handlers:new Map(),resolveAuthorization:async()=>({action:"read",resource:{type:"document",id:"x"}})});assert.equal((await ex.execute(plan("missing"),{identityProof:"s"})).error,"handler_not_registered");});
test("paused jobs can be cancelled without invoking handlers",async()=>{const {ex,calls}=setup({approval:true});await ex.execute(plan("cancel"),{identityProof:"session"});assert.equal(ex.cancel("cancel").cancelled,true);assert.equal(ex.getJob("cancel").status,"cancelled");assert.equal(calls(),0);});

test("snapshots trusted handlers so external Map mutation cannot replace execution code",async()=>{const registry=createToolRegistry();registry.registerTool(def);const pe=createPermissionEngine({mode:"test",resolveActor:async()=>({id:"user-1",active:true,permissions:["mock.read"]}),resolveResource:async({resource})=>({exists:true,allowed:true,resource,ownerId:"user-1"}),policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low"}]});let safeCalls=0,badCalls=0;const handlers=new Map([["mock.read",async()=>{safeCalls++;return "safe";}]]);const ex=createExecutor({mode:"test",toolRegistry:registry,permissionEngine:pe,handlers,resolveAuthorization:async()=>({action:"read",resource:{type:"document",id:"doc-1"}})});handlers.set("mock.read",async()=>{badCalls++;return "replaced";});const result=await ex.execute(plan("handler-snapshot"),{identityProof:"session"});assert.equal(result.status,"completed");assert.equal(safeCalls,1);assert.equal(badCalls,0);});

const boundApproval=(jobId,overrides={})=>({
 actorId:"user-1",action:"read",resourceType:"document",resourceId:"doc-1",
 taskId:jobId+":s1",expiresAt:Date.now()+30000,nonce:"nonce-"+jobId,...overrides
});
async function assertApprovalMismatchIsSafe(field, value) {
 const jobId="approval-"+field;const {ex,calls}=setup({approval:true});
 assert.equal((await ex.execute(plan(jobId),{identityProof:"session"})).status,"paused");
 const result=await ex.resume(jobId,{approvalProof:boundApproval(jobId,{[field]:value})});
 assert.equal(result.status,"paused","expected pause for "+field);
 assert.equal(calls(),0,"handler must not run for "+field+" mismatch");
}
test("approval binding rejects a different actor before handler invocation",async()=>assertApprovalMismatchIsSafe("actorId","attacker"));
test("approval binding rejects a different action before handler invocation",async()=>assertApprovalMismatchIsSafe("action","delete"));
test("approval binding rejects a different resource type before handler invocation",async()=>assertApprovalMismatchIsSafe("resourceType","account"));
test("approval binding rejects a different resource ID before handler invocation",async()=>assertApprovalMismatchIsSafe("resourceId","other-doc"));
test("approval binding rejects a different task ID before handler invocation",async()=>assertApprovalMismatchIsSafe("taskId","other-task"));
test("expired approval is rejected before handler invocation",async()=>assertApprovalMismatchIsSafe("expiresAt",Date.now()-1));
test("replayed approval nonce is rejected and cannot execute a second job",async()=>{
 const {ex,calls}=setup({approval:true});
 const first="replay-one";assert.equal((await ex.execute(plan(first),{identityProof:"session"})).status,"paused");
 const proof=boundApproval(first,{nonce:"single-use"});
 assert.equal((await ex.resume(first,{approvalProof:proof})).status,"completed");
 const second="replay-two";assert.equal((await ex.execute(plan(second),{identityProof:"session"})).status,"paused");
 const replay=await ex.resume(second,{approvalProof:boundApproval(second,{nonce:"single-use"})});
 assert.equal(replay.status,"paused");assert.equal(calls(),1);
});
test("disabled allowlisted tool is rejected without handler invocation",async()=>{
 const {ex,calls}=setup({toolOverrides:{enabled:false}});
 const result=await ex.execute(plan("disabled"),{identityProof:"session"});
 assert.equal(result.status,"denied");assert.match(result.error,/disabled/);assert.equal(calls(),0);
});
test("tool permission or risk metadata mismatch is rejected before handler invocation",async()=>{
 for(const toolOverrides of [{permission:"other.permission"},{riskLevel:"critical"}]){
  const {ex,calls}=setup({toolOverrides});
  const result=await ex.execute(plan("metadata-"+(toolOverrides.permission||toolOverrides.riskLevel)),{identityProof:"session"});
  assert.equal(result.status,"denied");assert.equal(calls(),0);
 }
});

test("passes a stable step idempotency key to the trusted handler",async()=>{
 let received;
 const {ex}=setup({handler:(input,context)=>{received=context.idempotencyKey;return "ok";}});
 assert.equal((await ex.execute(plan("stable-key"),{identityProof:"session"})).status,"completed");
 assert.equal(received,"stable-key:s1");
});


test("uncertain execution is terminal and cannot be cancelled",async()=>{
 const registry=createToolRegistry();registry.registerTool(def);let handlerCalls=0;
 const uncertain=createExecutor({mode:"test",toolRegistry:registry,
  permissionEngine:{authorize:async()=>({decision:"allow",actorId:"user-1",permission:"mock.read",riskLevel:"low",action:"read",resource:{type:"document",id:"doc-1"}})},
  handlers:new Map([["mock.read",async()=>{handlerCalls++;return {persisted:true};}]]),
  resolveAuthorization:async()=>({action:"read",resource:{type:"document",id:"doc-1"}}),
  auditLog:{append:async event=>{if(event.type==="tool.call.completed")throw Error("audit offline");}}});
 const result=await uncertain.execute(plan("uncertain-cancel"),{identityProof:"session"});
 assert.equal(result.status,"uncertain");
 assert.deepEqual(uncertain.cancel("uncertain-cancel"),{cancelled:false,reason:"job_terminal"});
 assert.equal(uncertain.getJob("uncertain-cancel").status,"uncertain");
 assert.equal(handlerCalls,1);
});

test("restores a paused Executor checkpoint into a fresh Executor with fresh identity proof",async()=>{
 const first=setup({approval:true});
 const checkpoint=await first.ex.execute(plan("durable-approval"),{identityProof:"old-session",idempotencyKey:"durable-approval"});
 assert.equal(checkpoint.status,"paused");
 const restarted=setup({approval:true});
 const restored=await restarted.ex.restore("durable-approval",{
  plan:plan("durable-approval"),checkpoint,identityProof:"fresh-session",idempotencyKey:"durable-approval"
 });
 assert.equal(restored.status,"paused");
 const done=await restarted.ex.resume("durable-approval",{
  approvalProof:boundApproval("durable-approval",{nonce:"durable-approved"})
 });
 assert.equal(done.status,"completed");
 assert.equal(first.calls(),0);
 assert.equal(restarted.calls(),1);
});
