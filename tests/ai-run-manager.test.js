import test from "node:test";
import assert from "node:assert/strict";
import { createRunManager, createMockRunStorage } from "../lib/ai-core/run-manager.js";

const proposal = () => ({ goal: "mock task", steps: [{ id: "step-1", tool: "mock.read", input: { value: "x" } }] });
function fixture({ executor, allow = true, clock = () => 1000, workerId = "worker-a", storage = createMockRunStorage(), retrySafetyResolver, authorizeTransition } = {}) {
  let authorized = allow;
  const calls = [];
  const runExecutor = executor || {
    async execute(plan, context) { calls.push({ kind: "execute", plan, context }); return { jobId: plan.planId, status: "completed" }; },
    async resume(jobId, proof) { calls.push({ kind: "resume", jobId, proof }); return { jobId, status: "completed" }; },
    cancel(jobId) { calls.push({ kind: "cancel", jobId }); return { cancelled: true }; },
    getJob() { return null; },
  };
  const manager = createRunManager({
    mode: "test", storage, executor: runExecutor, workerId, clock, leaseTtlMs: 100,
    resolveActor: async (proof) => proof === "session-a" ? { id: "actor-a", active: true } : { id: "actor-b", active: true },
    authorizeTransition: authorizeTransition || (async ({ actorId, action, job }) => {
      calls.push({ kind: "authorize", actorId, action, jobId: job?.jobId || null });
      return authorized && (!job || job.actorId === actorId);
    }),
    maxAttempts: 2,
    retrySafetyResolver: retrySafetyResolver || (async () => false),
  });
  return { manager, storage, calls, deny() { authorized = false; }, allow() { authorized = true; } };
}
async function create(manager, jobId = "job-a", key = "key-a", identityProof = "session-a") {
  return manager.create({ jobId, idempotencyKey: key, plan: proposal(), identityProof });
}

test("persists queued jobs and restores them through a new manager instance", async () => {
  const f = fixture(); await create(f.manager);
  const restarted = fixture({ storage: f.storage, workerId: "worker-b" });
  assert.equal((await restarted.manager.status("job-a", "session-a")).status, "queued");
  assert.equal((await restarted.manager.start("job-a", "session-a")).status, "completed");
});
test("duplicate idempotency requests return the original job; changed job binding conflicts", async () => {
  const f = fixture(); const first = await create(f.manager);
  const duplicate = await create(f.manager);
  assert.equal(first.created, true); assert.equal(duplicate.created, false);
  assert.equal(duplicate.job.jobId, first.job.jobId);
  await assert.rejects(() => create(f.manager, "job-b", "key-a"), /idempotency_conflict/);
});
test("concurrent starts acquire one lease and execute only once", async () => {
  let release; let executions = 0;
  const wait = new Promise((resolve) => { release = resolve; });
  const executor = { async execute(plan) { executions++; await wait; return { jobId: plan.planId, status: "completed" }; },
    async resume() { throw Error("unused"); }, cancel() {}, getJob() { return null; } };
  const f = fixture({ executor }); await create(f.manager);
  const first = f.manager.start("job-a", "session-a");
  const second = await f.manager.start("job-a", "session-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executions, 1); assert.ok(["queued", "running"].includes(second.status));
  release(); assert.equal((await first).status, "completed");
});
test("active lease blocks a second worker", async () => {
  const f = fixture(); await create(f.manager);
  const lease = f.storage.acquireLease("job-a", "other-worker", 1000, 100);
  assert.ok(lease);
  const second = fixture({ storage: f.storage, workerId: "worker-b" });
  assert.equal((await second.manager.start("job-a", "session-a")).status, "queued");
  assert.equal(second.calls.filter((c) => c.kind === "execute").length, 0);
});
test("expired lease recovery fails closed without replaying uncertain execution", async () => {
  let now = 1000; const f = fixture({ clock: () => now }); await create(f.manager);
  const record = f.storage.get("job-a"); record.status = "running"; record.attempts = 1; f.storage.save(record);
  f.storage.acquireLease("job-a", "dead-worker", now, 100);
  now = 1201;
  const recovered = await f.manager.recover("job-a", "session-a");
  assert.equal(recovered.status, "uncertain");
  assert.equal(recovered.error, "recovery_uncertain_execution");
  assert.equal(f.calls.filter((c) => c.kind === "execute").length, 0);
});
test("pause and cancel are authorized lifecycle transitions", async () => {
  const f = fixture(); await create(f.manager);
  assert.equal((await f.manager.pause("job-a", "session-a")).status, "paused");
  assert.equal((await f.manager.cancel("job-a", "session-a")).status, "cancelled");
});
test("approval pause is persisted and resumes through Executor approval path", async () => {
  const calls = [];
  const executor = {
    async execute(plan) { calls.push("execute"); return { jobId: plan.planId, status: "paused", pendingApprovalStep: "step-1" }; },
    async resume(jobId, proof) { calls.push(proof); return { jobId, status: "completed" }; },
    cancel() {}, getJob() { return null; },
  };
  const f = fixture({ executor }); await create(f.manager);
  assert.equal((await f.manager.start("job-a", "session-a")).status, "paused");
  assert.equal((await f.manager.resume("job-a", "session-a", { token: "approved" })).status, "completed");
  assert.deepEqual(calls, ["execute", { approvalProof: { token: "approved" }, identityProof: "session-a" }]);
});
test("unauthorized state transitions are rejected", async () => {
  const f = fixture(); await create(f.manager); f.deny();
  await assert.rejects(() => f.manager.start("job-a", "session-a"), /unauthorized/);
  await assert.rejects(() => f.manager.cancel("job-a", "session-a"), /unauthorized/);
});
test("status is scoped to the trusted actor and does not accept caller actor overrides", async () => {
  const f = fixture(); await create(f.manager);
  await assert.rejects(() => f.manager.status("job-a", "session-b"), /unauthorized/);
});
test("handler failure is persisted and is not automatically retried", async () => {
  const executor = { async execute(plan) { return { jobId: plan.planId, status: "failed", error: "mock_handler_failure" }; },
    async resume() {}, cancel() {}, getJob() { return null; } };
  const f = fixture({ executor }); await create(f.manager);
  const failed = await f.manager.start("job-a", "session-a");
  assert.equal(failed.status, "failed"); assert.equal(failed.error, "mock_handler_failure");
  await assert.rejects(() => f.manager.retry("job-a", "session-a"), /retry_not_idempotent_safe/);
});
test("retry is bounded and requires trusted idempotency safety", async () => {
  let executions = 0; const idempotencyKeys = [];
  const executor = { async execute(plan, context) { executions++; idempotencyKeys.push(context.idempotencyKey); return { jobId: plan.planId, status: executions === 1 ? "failed" : "completed" }; },
    async resume() {}, cancel() {}, getJob() { return null; } };
  const f = fixture({ executor, retrySafetyResolver: async () => true }); await create(f.manager);
  assert.equal((await f.manager.start("job-a", "session-a")).status, "failed");
  assert.equal((await f.manager.retry("job-a", "session-a")).status, "completed");
  assert.equal(executions, 2); assert.deepEqual(idempotencyKeys, ["job-a", "job-a"]);
  await assert.rejects(() => f.manager.retry("job-a", "session-a"), /retry_limit_or_state/);
});
test("job identity, plan and actor cannot be overwritten by lifecycle requests", async () => {
  const f = fixture(); await create(f.manager);
  const before = await f.manager.status("job-a", "session-a");
  assert.equal(before.actorId, "actor-a"); assert.equal(before.plan, undefined);
  await assert.rejects(() => f.manager.resume("job-a", "session-a", { actorId: "actor-b", jobId: "job-b" }), /job_not_paused/);
  assert.equal((await f.manager.status("job-a", "session-a")).actorId, "actor-a");
});

test("cancel cannot race an active lease and a cancelled job cannot later start", async () => {
  const f = fixture(); await create(f.manager);
  const lease = f.storage.acquireLease("job-a", "worker-a", 1000, 100);
  assert.ok(lease);
  await assert.rejects(() => f.manager.cancel("job-a", "session-a"), /job_running/);
  f.storage.releaseLease("job-a", "worker-a", lease.token);
  assert.equal((await f.manager.cancel("job-a", "session-a")).status, "cancelled");
  assert.equal((await f.manager.start("job-a", "session-a")).status, "cancelled");
  assert.equal(f.calls.filter((c) => c.kind === "execute").length, 0);
});


test("resume re-reads the latest job after authorization and cannot revive a cancelled job", async () => {
  let releaseResumeAuth;
  let enteredResumeAuth;
  const entered = new Promise((resolve) => { enteredResumeAuth = resolve; });
  const blocked = new Promise((resolve) => { releaseResumeAuth = resolve; });
  const f = fixture({ authorizeTransition: async ({ actorId, action, job }) => {
    if (action === "job.resume") { enteredResumeAuth(); await blocked; }
    return actorId === "actor-a" && (!job || job.actorId === actorId);
  } });
  await create(f.manager);
  assert.equal((await f.manager.pause("job-a", "session-a")).status, "paused");
  const resuming = f.manager.resume("job-a", "session-a", { token: "approval" });
  await entered;
  assert.equal((await f.manager.cancel("job-a", "session-a")).status, "cancelled");
  releaseResumeAuth();
  assert.equal((await resuming).status, "cancelled");
  assert.equal((await f.manager.status("job-a", "session-a")).status, "cancelled");
  assert.equal(f.calls.filter((call) => call.kind === "resume" || call.kind === "execute").length, 0);
});

test("lease generation increases after release and fenced writes reject an old token", async () => {
  const storage = createMockRunStorage();
  const f = fixture({ storage });
  await create(f.manager);
  const first = storage.acquireLease("job-a", "worker-a", 1000, 100);
  assert.equal(first.token, 1);
  storage.releaseLease("job-a", "worker-a", first.token);
  const second = storage.acquireLease("job-a", "worker-b", 1000, 100);
  assert.equal(second.token, 2);
  const record = storage.get("job-a");
  record.status = "failed";
  record.leaseToken = first.token;
  record.fencingToken = first.token;
  assert.throws(() => storage.saveFenced(record, "worker-a", first.token, 1000), /stale_lease/);
});

test("expired lease fences a still-running handler and stale worker result cannot overwrite recovery", async () => {
  let now = 1000;
  let finishHandler;
  const handlerWait = new Promise((resolve) => { finishHandler = resolve; });
  const executor = {
    async execute(plan) {
      await handlerWait;
      return { jobId: plan.planId, status: "completed", value: "late-worker-result" };
    },
    async resume() { throw Error("unused"); }, cancel() {}, getJob() { return null; },
  };
  const f = fixture({ executor, clock: () => now, workerId: "old-worker" });
  await create(f.manager);
  const oldExecution = f.manager.start("job-a", "session-a");
  await new Promise((resolve) => setImmediate(resolve));
  now = 1201;
  const newerWorker = fixture({ storage: f.storage, clock: () => now, workerId: "new-worker" });
  const recovered = await newerWorker.manager.recover("job-a", "session-a");
  assert.equal(recovered.status, "uncertain");
  assert.equal(recovered.error, "recovery_uncertain_execution");
  assert.equal(recovered.fencingToken, 2);
  finishHandler();
  assert.equal((await oldExecution).status, "uncertain");
  const finalRecord = f.storage.get("job-a");
  assert.equal(finalRecord.status, "uncertain");
  assert.equal(finalRecord.error, "recovery_uncertain_execution");
  assert.equal(finalRecord.fencingToken, 2);
});

test("persistent job records and public status never contain raw identity credentials", async () => {
  const f = fixture();
  await create(f.manager);
  const stored = f.storage.get("job-a");
  assert.equal(Object.hasOwn(stored, "identityProof"), false);
  const visible = await f.manager.status("job-a", "session-a");
  assert.equal(Object.hasOwn(visible, "identityProof"), false);
  assert.equal(JSON.stringify(visible).includes("session-a"), false);
});


test("uncertain remains terminal across every lifecycle operation and recovery",async()=>{
 let executions=0;
 const f=fixture({executor:{async execute(plan){executions++;return {jobId:plan.planId,status:"uncertain",error:"side_effect_unknown"};},async resume(){throw Error("must not resume");},cancel(){return {cancelled:false};},getJob(){return null;}}});
 await create(f.manager);
 assert.equal((await f.manager.start("job-a","session-a")).status,"uncertain");
 assert.equal((await f.manager.cancel("job-a","session-a")).status,"uncertain");
 assert.equal((await f.manager.recover("job-a","session-a")).status,"uncertain");
 await assert.rejects(()=>f.manager.pause("job-a","session-a"),/job_not_paused_safe_state/);
 await assert.rejects(()=>f.manager.resume("job-a","session-a"),/job_not_paused/);
 await assert.rejects(()=>f.manager.retry("job-a","session-a"),/retry_limit_or_state/);
 assert.equal((await f.manager.start("job-a","session-a")).status,"uncertain");
 assert.equal(executions,1);
});
