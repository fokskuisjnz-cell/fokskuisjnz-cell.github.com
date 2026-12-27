import test from "node:test";
import assert from "node:assert/strict";
import { createRunManager } from "../lib/ai-core/run-manager.js";
import { createMockD1RunStorage, assertProductionRunStorage } from "../lib/ai-core/d1-run-storage.js";
import { createMockIdentityProvider, createTrustedActorResolver } from "../lib/ai-core/trusted-identity.js";
import { createTrustedAuditLog } from "../lib/ai-core/audit-log.js";

const tokenA = "mock-session-token-actor-a-0123456789";
const tokenB = "mock-session-token-actor-b-0123456789";
let now = 1_900_000_000_000;
const provider = createMockIdentityProvider({
  clock: () => now,
  actors: [
    { id:"actor-a", tenantId:"tenant-a", active:true, permissions:["job.read","job.write"] },
    { id:"actor-b", tenantId:"tenant-b", active:true, permissions:["job.read","job.write"] },
  ],
  sessions: [
    { token:tokenA, sessionId:"session-a", actorId:"actor-a", tenantId:"tenant-a", expiresAt:now+86_400_000, active:true },
    { token:tokenB, sessionId:"session-b", actorId:"actor-b", tenantId:"tenant-b", expiresAt:now+86_400_000, active:true },
  ],
});
const resolver = createTrustedActorResolver({ identityProvider:provider, clock:()=>now });
const resolveActor = async (proof) => {
  const token = proof === "session-a" ? tokenA : proof === "session-b" ? tokenB : null;
  if (!token) return null;
  return resolver.resolve(new Request("https://nexus.invalid", { headers:{ Cookie:"__Host-nexus_session="+token } }));
};
const proposal = () => ({ goal:"durable integration", steps:[{ id:"step-1", tool:"mock.read", input:{ value:"x" } }] });
function fixture({ state, executor, workerId="worker-a", allow=true, retrySafetyResolver=async()=>false, clock=()=>now }={}) {
  const storage = createMockD1RunStorage({ state, clock });
  const runExecutor = executor || {
    async execute(plan) { return { jobId:plan.planId, status:"completed", completedSteps:["step-1"], results:{"step-1":{ok:true}} }; },
    async resume(jobId) { return { jobId, status:"completed", completedSteps:["step-1"], results:{"step-1":{ok:true}} }; },
    async cancel() { return { cancelled:true }; },
    getJob() { return null; },
  };
  const manager = createRunManager({
    mode:"test", storage, executor:runExecutor, workerId, clock, leaseTtlMs:100,
    resolveActor,
    authorizeTransition:async ({actorId,tenantId,action,job}) =>
      allow && actorId==="actor-a" && tenantId==="tenant-a" &&
      (!job || (job.actorId===actorId && job.tenantId===tenantId)),
    retrySafetyResolver, maxAttempts:2,
  });
  return { manager, storage, executor:runExecutor, state:storage.state };
}
async function create(manager, jobId="job-durable", key="idem-durable", proof="session-a") {
  return manager.create({ jobId, idempotencyKey:key, plan:proposal(), identityProof:proof });
}
function restart(f, options={}) {
  return fixture({ state:f.state, executor:f.executor, workerId:"worker-restarted", ...options });
}

test("Async D1 Create, Read, Update and List are awaited through Run Manager", async () => {
  const f=fixture(); const made=await create(f.manager);
  assert.equal(made.created,true);
  assert.equal((await f.manager.status("job-durable","session-a")).status,"queued");
  assert.equal((await f.manager.list("session-a")).length,1);
  assert.equal((await f.manager.start("job-durable","session-a")).status,"completed");
  assert.equal((await f.manager.status("job-durable","session-a")).version,3);
});

test("Async SaveFenced persists executor result and step state", async () => {
  const f=fixture(); await create(f.manager);
  const done=await f.manager.start("job-durable","session-a");
  assert.equal(done.status,"completed");
  const stored=f.state.jobs.get("job-durable");
  assert.equal(stored.result.status,"completed");
  assert.equal(stored.version,3);
});

test("Async List and Recovery use tenant-scoped durable storage", async () => {
  const f=fixture(); await create(f.manager);
  assert.equal((await f.manager.list("session-a",{status:"queued"})).length,1);
  await assert.rejects(()=>f.manager.list("session-b"),/unauthorized/);
});

test("Resume restores a durable Executor checkpoint in a new Run Manager and Executor instance", async () => {
  const executor={ async execute(plan){return {jobId:plan.planId,status:"paused",pendingApprovalStep:"step-1"};},
    async resume(jobId){return {jobId,status:"completed",completedSteps:["step-1"]};}, async cancel(){}, getJob(){return null;} };
  const f=fixture({executor}); await create(f.manager);
  assert.equal((await f.manager.start("job-durable","session-a")).status,"paused");
  let restored=false;
  const restartedExecutor={ async execute(){throw Error("must not restart from beginning");},
    async restore(jobId,checkpoint){restored=true;assert.equal(checkpoint.checkpoint.pendingApprovalStep,"step-1");return {jobId,status:"paused"};},
    async resume(jobId){return {jobId,status:"completed",completedSteps:["step-1"]};}, async cancel(){}, getJob(){return null;} };
  const next=restart(f,{executor:restartedExecutor});
  assert.equal((await next.manager.resume("job-durable","session-a",{approvalId:"approved"})).status,"completed");
  assert.equal(restored,true);
});

test("Cancel succeeds after constructing a new Run Manager instance", async () => {
  const executor={ async execute(plan){return {jobId:plan.planId,status:"paused",pendingApprovalStep:"step-1"};},
    async resume(){throw Error("must not resume");}, async cancel(){return {cancelled:true};}, getJob(){return null;} };
  const f=fixture({executor}); await create(f.manager);
  await f.manager.start("job-durable","session-a");
  const next=restart(f);
  assert.equal((await next.manager.cancel("job-durable","session-a")).status,"cancelled");
});

test("Retry succeeds after constructing a new Run Manager instance when explicitly idempotent-safe", async () => {
  let executions=0;
  const executor={ async execute(plan){executions++;return {jobId:plan.planId,status:executions===1?"failed":"completed"};},
    async resume(){}, async cancel(){}, getJob(){return null;} };
  const f=fixture({executor}); await create(f.manager);
  assert.equal((await f.manager.start("job-durable","session-a")).status,"failed");
  const next=restart(f,{retrySafetyResolver:async()=>true});
  assert.equal((await next.manager.retry("job-durable","session-a")).status,"completed");
  assert.equal(executions,2);
});

test("Concurrent Resume is serialized by durable lease acquisition", async () => {
  let release, enteredResume; const wait=new Promise(r=>{release=r;}); const entered=new Promise(r=>{enteredResume=r;}); let resumes=0;
  const executor={ async execute(plan){return {jobId:plan.planId,status:"paused",pendingApprovalStep:"step-1"};},
    async resume(jobId){resumes++;enteredResume();await wait;return {jobId,status:"completed"};}, async cancel(){}, getJob(){return null;} };
  const f=fixture({executor}); await create(f.manager); await f.manager.start("job-durable","session-a");
  const other=restart(f);
  const first=f.manager.resume("job-durable","session-a",{approvalId:"ok"});
  await entered;
  const second=await other.manager.resume("job-durable","session-a",{approvalId:"ok"});
  assert.ok(["paused","running"].includes(second.status));
  assert.equal(resumes,1);
  release(); assert.equal((await first).status,"completed");
});

test("Expired lease recovery fences stale worker and never replays execution", async () => {
  let finish; const wait=new Promise(r=>{finish=r;}); let executions=0;
  const executor={ async execute(plan){executions++;await wait;return {jobId:plan.planId,status:"completed"};},
    async resume(){}, async cancel(){}, getJob(){return null;} };
  const f=fixture({executor}); await create(f.manager);
  const active=f.manager.start("job-durable","session-a");
  await new Promise(r=>setImmediate(r));
  now+=101;
  const next=restart(f);
  const recovered=await next.manager.recover("job-durable","session-a");
  assert.equal(recovered.status,"uncertain");
  finish();
  assert.equal((await active).status,"uncertain");
  assert.equal(executions,1);
});

test("Stale fencing token cannot overwrite a recovered job", async () => {
  const f=fixture(); await create(f.manager);
  const actor=await resolveActor("session-a");
  const lease=await f.storage.acquireLease({jobId:"job-durable",actorContext:actor,workerId:"old-worker",now,ttlMs:100});
  now+=101;
  const newer=await f.storage.acquireLease({jobId:"job-durable",actorContext:actor,workerId:"new-worker",now,ttlMs:100});
  await assert.rejects(()=>f.storage.saveFenced({jobId:"job-durable",actorContext:actor,workerId:"old-worker",
    fencingToken:lease.fencing_token,expectedVersion:1,patch:{status:"failed"},now}),/stale_fencing/);
  assert.ok(newer.fencing_token>lease.fencing_token);
});

test("Optimistic Lock Conflict rejects stale version writes", async () => {
  const f=fixture(); await create(f.manager); const actor=await resolveActor("session-a");
  const lease=await f.storage.acquireLease({jobId:"job-durable",actorContext:actor,workerId:"worker-a",now,ttlMs:100});
  const job=await f.storage.get("job-durable",actor);
  await f.storage.saveFenced({jobId:"job-durable",actorContext:actor,workerId:"worker-a",fencingToken:lease.fencing_token,
    expectedVersion:job.version,patch:{status:"paused"},now});
  await assert.rejects(()=>f.storage.saveFenced({jobId:"job-durable",actorContext:actor,workerId:"worker-a",
    fencingToken:lease.fencing_token,expectedVersion:job.version,patch:{status:"failed"},now}),/stale_fencing/);
});

test("Transaction failure is propagated and does not fabricate a created job", async () => {
  const f=fixture();
  const broken={...f.storage,create:async()=>{throw new Error("d1_batch_failed");}};
  const manager=createRunManager({mode:"test",storage:broken,executor:f.executor,workerId:"worker-b",
    resolveActor,authorizeTransition:async()=>true,clock:()=>now});
  await assert.rejects(()=>create(manager),/d1_batch_failed/);
  assert.equal(f.state.jobs.has("job-durable"),false);
});

test("Duplicate Job and Idempotency return one durable record", async () => {
  const f=fixture(); const one=await create(f.manager); const two=await create(f.manager);
  assert.equal(one.created,true); assert.equal(two.created,false);
  assert.equal(f.state.jobs.size,1);
  await assert.rejects(()=>create(f.manager,"job-other","idem-durable"),/idempotency_conflict/);
});

test("Invalid Actor or cross-Tenant access is denied", async () => {
  const f=fixture(); await create(f.manager);
  await assert.rejects(()=>f.manager.status("job-durable","not-a-session"),/unauthorized/);
  assert.equal(await f.storage.get("job-durable",await resolveActor("session-b")),null);
});

test("Unauthorized Recovery is denied before recovery state changes", async () => {
  const f=fixture(); await create(f.manager);
  const denied=createRunManager({mode:"test",storage:f.storage,executor:f.executor,workerId:"worker-denied",
    resolveActor,authorizeTransition:async({action})=>action!=="job.recover",clock:()=>now});
  await assert.rejects(()=>denied.recover("job-durable","session-a"),/unauthorized/);
  assert.equal((await f.manager.status("job-durable","session-a")).status,"queued");
});

test("uncertain jobs are terminal and never automatically executed again", async () => {
  let executions=0;
  const executor={async execute(plan){executions++;return {jobId:plan.planId,status:"uncertain",error:"side_effect_unknown"};},
    async resume(){throw Error("must not resume");},async cancel(){},getJob(){return null;}};
  const f=fixture({executor}); await create(f.manager);
  assert.equal((await f.manager.start("job-durable","session-a")).status,"uncertain");
  assert.equal((await f.manager.recover("job-durable","session-a")).status,"uncertain");
  assert.equal((await f.manager.status("job-durable","session-a")).status,"uncertain");
  assert.equal(executions,1);
});

test("Storage failure after handler completion is propagated, never reported as success", async () => {
  const f=fixture(); await create(f.manager);
  let writes=0;
  const failing={...f.storage,saveFenced:async(args)=>{writes++;if(writes===2)throw new Error("d1_storage_unavailable");return f.storage.saveFenced(args);}};
  const manager=createRunManager({mode:"test",storage:failing,executor:f.executor,workerId:"worker-failing",
    resolveActor,authorizeTransition:async({actorId,tenantId,job})=>actorId==="actor-a"&&tenantId==="tenant-a"&&(!job||job.actorId===actorId),
    clock:()=>now,leaseTtlMs:100});
  await assert.rejects(()=>manager.start("job-durable","session-a"),/d1_storage_unavailable/);
  assert.equal((await f.manager.status("job-durable","session-a")).status,"running");
});

test("Missing Storage Adapter fails closed", () => {
  assert.throws(()=>createRunManager({mode:"test",storage:null}),/Async fenced run storage adapter/);
});

test("Mock D1 Adapter is denied by the Production Readiness Gate", () => {
  const f=fixture();
  assert.throws(()=>assertProductionRunStorage(f.storage),/trusted D1/);
});

test("Lease renewal extends only the current worker lease", async () => {
  const f=fixture(); await create(f.manager);
  const actor=await resolveActor("session-a");
  await f.storage.acquireLease({jobId:"job-durable",actorContext:actor,workerId:"worker-a",now,ttlMs:50});
  const renewed=await f.manager.renewLease("job-durable","session-a");
  assert.equal(renewed.renewed,true);
  assert.equal(renewed.expiresAt,now+100);
});

test("Production Execution rejects Mock D1 before persisting or executing", async () => {
  const f=fixture();
  const auditStorage={kind:"production",async append(){},async list(){return [];},async healthCheck(){return true;}};
  const auditLog=createTrustedAuditLog({storage:auditStorage,clock:()=>now});
  const manager=createRunManager({mode:"execution",storage:f.storage,executor:f.executor,
    workerId:"worker-prod",resolveActor,authorizeTransition:async()=>true,auditLog});
  await assert.rejects(()=>create(manager),/trusted D1/);
  assert.equal(f.state.jobs.size,0);
});
