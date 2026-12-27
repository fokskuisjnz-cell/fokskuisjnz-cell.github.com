import test from "node:test";
import assert from "node:assert/strict";
import {createPlan} from "../lib/ai-core/planner.js";
import {createToolRegistry} from "../lib/ai-core/tool-registry.js";
import {createPermissionEngine} from "../lib/ai-core/permission-engine.js";
import {createExecutor} from "../lib/ai-core/executor.js";
const def={name:"mock.read",description:"Mock read",inputSchema:{type:"object",properties:{resourceId:{type:"string",minLength:1,maxLength:64}},required:["resourceId"],additionalProperties:false},permission:"mock.read",riskLevel:"low",enabled:true};
const plan=(id="job-1",rid="doc-1")=>createPlan({planId:id,goal:"Mock read",steps:[{id:"s1",tool:"mock.read",input:{resourceId:rid}}]});
function setup({denied=false,approval=false,handler}={}) {
 const registry=createToolRegistry();registry.registerTool(def);let calls=0;
 const pe=createPermissionEngine({resolveActor:async()=>({id:"user-1",active:true,permissions:denied?[]:["mock.read"]}),
 resolveResource:async({resource})=>({exists:true,allowed:resource.id!=="victim",resource,ownerId:"user-1"}),
 consumeApproval:async(p,c)=>p?.taskId===c.taskId&&p?.resource?.id===c.resource.id&&p.expiresAt>Date.now(),
 policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low",approvalRequired:approval}]});
 const ex=createExecutor({toolRegistry:registry,permissionEngine:pe,handlers:new Map([["mock.read",async i=>{calls++;if(handler) return handler(i);return {id:i.resourceId};}]]),
 resolveAuthorization:async({input})=>({action:"read",resource:{type:"document",id:input.resourceId}})});
 return {ex,calls:()=>calls};
}
test("runs an allowlisted mock handler after permission authorization",async()=>{const {ex,calls}=setup();assert.equal((await ex.execute(plan(),{identityProof:"session"})).status,"completed");assert.equal(calls(),1);});
test("unauthorized actor is denied before handler",async()=>{const {ex,calls}=setup({denied:true});assert.equal((await ex.execute(plan("denied"),{identityProof:"session"})).status,"denied");assert.equal(calls(),0);});
test("unknown tool is rejected without handler invocation",async()=>{const {ex,calls}=setup();const p=createPlan({planId:"bad-tool",goal:"x",steps:[{id:"s1",tool:"mock.unknown"}]});assert.equal((await ex.execute(p,{identityProof:"session"})).error,"tool_not_allowlisted");assert.equal(calls(),0);});
test("IDOR resource is denied before handler",async()=>{const {ex,calls}=setup();assert.equal((await ex.execute(plan("idor","victim"),{identityProof:"session"})).status,"denied");assert.equal(calls(),0);});
test("approval requirement pauses and valid bound approval resumes",async()=>{const {ex,calls}=setup({approval:true});const paused=await ex.execute(plan("approval"),{identityProof:"session"});assert.equal(paused.status,"paused");assert.equal(calls(),0);const done=await ex.resume("approval",{approvalProof:{taskId:"approval:s1",resource:{id:"doc-1"},expiresAt:Date.now()+30000}});assert.equal(done.status,"completed");assert.equal(calls(),1);});
test("mismatched approval remains paused and never invokes handler",async()=>{const {ex,calls}=setup({approval:true});await ex.execute(plan("bad-approval"),{identityProof:"session"});const result=await ex.resume("bad-approval",{approvalProof:{taskId:"wrong",resource:{id:"doc-1"},expiresAt:Date.now()+30000}});assert.equal(result.status,"paused");assert.equal(calls(),0);});
test("handler failure stops job and is not retried",async()=>{const {ex,calls}=setup({handler:()=>{throw Error("mock failure");}});const p=plan("failure");assert.equal((await ex.execute(p,{identityProof:"session"})).status,"failed");await ex.execute(p,{identityProof:"session"});assert.equal(calls(),1);});
test("duplicate job execution is idempotent and changed plan id is rejected",async()=>{const {ex,calls}=setup();const p=plan("once");await ex.execute(p,{identityProof:"session"});await ex.execute(p,{identityProof:"session"});assert.equal(calls(),1);await assert.rejects(()=>ex.execute(plan("once","other"),{identityProof:"session"}),/different plan/);});
test("missing handler and malformed authorization context fail closed",async()=>{const registry=createToolRegistry();registry.registerTool(def);const pe=createPermissionEngine({resolveActor:async()=>({id:"u",active:true,permissions:["mock.read"]}),resolveResource:async({resource})=>({exists:true,allowed:true,resource}),policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low"}]});const ex=createExecutor({toolRegistry:registry,permissionEngine:pe,handlers:new Map(),resolveAuthorization:async()=>({action:"read",resource:{type:"document",id:"x"}})});assert.equal((await ex.execute(plan("missing"),{identityProof:"s"})).error,"handler_not_registered");});
test("paused jobs can be cancelled without invoking handlers",async()=>{const {ex,calls}=setup({approval:true});await ex.execute(plan("cancel"),{identityProof:"session"});assert.equal(ex.cancel("cancel").cancelled,true);assert.equal(ex.getJob("cancel").status,"cancelled");assert.equal(calls(),0);});

test("snapshots trusted handlers so external Map mutation cannot replace execution code",async()=>{const registry=createToolRegistry();registry.registerTool(def);const pe=createPermissionEngine({resolveActor:async()=>({id:"user-1",active:true,permissions:["mock.read"]}),resolveResource:async({resource})=>({exists:true,allowed:true,resource}),policies:[{action:"read",resourceType:"document",permission:"mock.read",riskLevel:"low"}]});let safeCalls=0,badCalls=0;const handlers=new Map([["mock.read",async()=>{safeCalls++;return "safe";}]]);const ex=createExecutor({toolRegistry:registry,permissionEngine:pe,handlers,resolveAuthorization:async()=>({action:"read",resource:{type:"document",id:"doc-1"}})});handlers.set("mock.read",async()=>{badCalls++;return "replaced";});const result=await ex.execute(plan("handler-snapshot"),{identityProof:"session"});assert.equal(result.status,"completed");assert.equal(safeCalls,1);assert.equal(badCalls,0);});
