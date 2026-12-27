import { createPlan } from "./planner.js";
import { isTrustedAuditAdapter } from "./audit-log.js";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const TERMINAL = new Set(["completed", "failed", "cancelled", "uncertain"]);
const clone = (value) => JSON.parse(JSON.stringify(value));
const freeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
const fingerprint = (plan) => JSON.stringify({
  goal: plan.goal,
  steps: plan.steps.map(({ id, tool, input, dependsOn, approvalHint }) =>
    ({ id, tool, input, dependsOn, approvalHint })),
});

/** In-memory test adapter only. Fencing is atomic only within this JS process. */
export function createMockRunStorage() {
  const jobs = new Map();
  const idempotency = new Map();
  const leases = new Map();
  const generations = new Map();
  return Object.freeze({
    kind: "mock",
    get(jobId) { const item = jobs.get(jobId); return item ? clone(item) : null; },
    list() { return [...jobs.values()].map(clone); },
    create(record, key, fp) {
      const prior = idempotency.get(key);
      if (prior) {
        if (prior.fingerprint !== fp || prior.jobId !== record.jobId) throw new Error("idempotency_conflict");
        return { created: false, job: clone(jobs.get(prior.jobId)) };
      }
      if (jobs.has(record.jobId)) throw new Error("job_id_conflict");
      jobs.set(record.jobId, clone(record));
      idempotency.set(key, { jobId: record.jobId, fingerprint: fp });
      return { created: true, job: clone(record) };
    },
    // Unfenced save exists solely for direct fixture setup; Run Manager never uses it.
    save(record) {
      if (!jobs.has(record.jobId)) throw new Error("unknown_job");
      jobs.set(record.jobId, clone(record));
      return clone(record);
    },
    saveFenced(record, owner, token, now) {
      const lease = leases.get(record.jobId);
      if (!lease || lease.owner !== owner || lease.token !== token || lease.expiresAt <= now ||
          record.leaseToken !== token || record.fencingToken !== token) throw new Error("stale_lease");
      if (!jobs.has(record.jobId)) throw new Error("unknown_job");
      jobs.set(record.jobId, clone(record));
      return clone(record);
    },
    acquireLease(jobId, owner, now, ttlMs) {
      const current = leases.get(jobId);
      if (current && current.expiresAt > now) return null;
      const token = (generations.get(jobId) || 0) + 1;
      generations.set(jobId, token);
      const lease = { owner, token, expiresAt: now + ttlMs };
      leases.set(jobId, lease);
      return Object.freeze({ ...lease });
    },
    getLease(jobId) {
      const lease = leases.get(jobId);
      return lease ? Object.freeze({ ...lease }) : null;
    },
    releaseLease(jobId, owner, token) {
      const current = leases.get(jobId);
      if (!current || current.owner !== owner || current.token !== token) return false;
      leases.delete(jobId);
      return true;
    },
  });
}

export function createRunManager({
  storage, executor, resolveActor, authorizeTransition, workerId,
  clock = () => Date.now(), leaseTtlMs = 30_000, maxAttempts = 2,
  retrySafetyResolver = async () => false, auditLog, mode = "execution",
} = {}) {
  if (!["execution", "test"].includes(mode)) throw new TypeError("Run Manager mode must be execution or test");
  if (mode === "execution" && (!isTrustedAuditAdapter(auditLog) || typeof auditLog.assertReady !== "function"))
    throw new TypeError("Execution Mode requires a Trusted Audit Adapter");
  if (mode === "test" && auditLog && typeof auditLog.append !== "function")
    throw new TypeError("Test Audit Log must expose append");
  if (!storage || !["get", "list", "create", "saveFenced", "acquireLease", "getLease", "releaseLease"]
    .every((name) => typeof storage[name] === "function")) throw new TypeError("Fenced run storage adapter is required");
  if (!executor || !["execute", "resume", "cancel", "getJob"].every((name) => typeof executor[name] === "function"))
    throw new TypeError("Trusted Executor is required");
  if (typeof resolveActor !== "function" || typeof authorizeTransition !== "function")
    throw new TypeError("Trusted actor and transition authorization adapters are required");
  if (typeof workerId !== "string" || !SAFE_ID.test(workerId)) throw new TypeError("Valid server workerId required");
  if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 100) throw new TypeError("leaseTtlMs must be at least 100ms");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new TypeError("maxAttempts must be between 1 and 3");
  if (typeof retrySafetyResolver !== "function") throw new TypeError("Trusted retrySafetyResolver required");
  if (auditLog && typeof auditLog.append !== "function") throw new TypeError("Trusted Audit Log required");

  async function authorize(identityProof, action, job) {
    let actor;
    try { actor = await resolveActor(identityProof); } catch { throw new Error("unauthorized"); }
    if (!actor || actor.active !== true || typeof actor.id !== "string" || !SAFE_ID.test(actor.id))
      throw new Error("unauthorized");
    let allowed = false;
    try {
      allowed = await authorizeTransition(Object.freeze({
        actorId: actor.id, action, job: job ? freeze(clone(job)) : null,
      })) === true;
    } catch { allowed = false; }
    if (!allowed) throw new Error("unauthorized");
    return actor;
  }
  function publicJob(job) {
    const { plan, fingerprint: fp, ...safe } = job;
    return freeze(clone(safe));
  }
  function fencedSave(job, lease) {
    job.leaseToken = lease.token;
    job.fencingToken = lease.token;
    return storage.saveFenced(job, workerId, lease.token, clock());
  }
  function acquire(jobId) {
    return storage.acquireLease(jobId, workerId, clock(), leaseTtlMs);
  }
  async function assertAuditReady() {
    if (mode === "execution") await auditLog.assertReady();
  }
  async function audit(type, job, decision, details = {}) {
    await assertAuditReady();
    if (auditLog) await auditLog.append({
      type, actorId: job?.actorId, jobId: job?.jobId, decision, details,
    });
  }

  async function create({ jobId, idempotencyKey, plan: proposal, identityProof } = {}) {
    await assertAuditReady();
    if (!SAFE_ID.test(jobId || "") || typeof idempotencyKey !== "string" ||
        !SAFE_ID.test(idempotencyKey) || typeof identityProof !== "string" || !identityProof)
      throw new TypeError("jobId, idempotencyKey and identityProof are required");
    const actor = await authorize(identityProof, "job.create", null);
    const plan = createPlan({ ...proposal, planId: jobId });
    const fp = fingerprint(plan), now = clock();
    const record = {
      jobId, actorId: actor.id, plan: clone(plan), fingerprint: fp,
      status: "queued", attempts: 0, createdAt: now, updatedAt: now,
      error: null, result: null, pendingApproval: false, leaseToken: null, fencingToken: 0,
    };
    // Audit the authorized creation intent before persistence; append failure creates no job.
    await audit("job.create.requested", record, "authorized");
    const outcome = storage.create(record, actor.id + ":" + idempotencyKey, fp);
    if (outcome.job.actorId !== actor.id) throw new Error("unauthorized");
    return Object.freeze({ created: outcome.created, job: publicJob(outcome.job) });
  }

  async function start(jobId, identityProof) {
    await assertAuditReady();
    const initial = storage.get(jobId);
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.start", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "queued") return publicJob(latest);
    const lease = acquire(jobId);
    if (!lease) return publicJob(storage.get(jobId) || latest);
    try {
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status !== "queued") return publicJob(current);
      const job = { ...current, status: "running", attempts: current.attempts + 1,
        updatedAt: clock(), leaseToken: lease.token, fencingToken: lease.token };
      // Append the lifecycle event before changing persisted state or invoking Executor.
      await audit("job.started", job, "running", { attempt: job.attempts, fencingToken: lease.token });
      fencedSave(job, lease);
      let result;
      try {
        result = await executor.execute({
          ...job.plan, planId: job.jobId + (job.attempts > 1 ? ":retry:" + job.attempts : ""),
        }, { identityProof, idempotencyKey: job.jobId });
      } catch (error) {
        result = { status: "failed", error: error instanceof Error ? error.message : "execution_failed" };
      }
      const after = storage.get(jobId);
      if (!after || after.fencingToken !== lease.token || after.status !== "running") return publicJob(after || job);
      const completed = { ...after,
        status: result.status === "completed" ? "completed" : result.status === "paused" ? "paused"
          : result.status === "cancelled" ? "cancelled" : result.status === "uncertain" ? "uncertain" : "failed",
        pendingApproval: result.status === "paused", result, error: result.error || null, updatedAt: clock(),
      };
      try { await audit("job.lifecycle", completed, completed.status, { fencingToken: lease.token }); fencedSave(completed, lease); } catch (error) {
        if (error.message === "stale_lease") return publicJob(storage.get(jobId) || after);
        throw error;
      }
      return publicJob(completed);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function pause(jobId, identityProof) {
    await assertAuditReady();
    const initial = storage.get(jobId); if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.pause", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = acquire(jobId);
    if (!lease) throw new Error("job_not_paused_safe_state");
    try {
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status !== "queued") throw new Error("job_not_paused_safe_state");
      const paused = { ...current, status: "paused", pendingApproval: false, updatedAt: clock(),
        leaseToken: lease.token, fencingToken: lease.token };
      await audit("job.lifecycle", paused, "paused", { reason: "operator_pause" });
      fencedSave(paused, lease); return publicJob(paused);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function resume(jobId, identityProof, approvalProof) {
    await assertAuditReady();
    const initial = storage.get(jobId);
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.resume", initial);
    // Re-read after authorization: never trust the pre-authorization snapshot.
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "paused") {
      if (latest.status === "cancelled") return publicJob(latest);
      throw new Error("job_not_paused");
    }
    const lease = acquire(jobId);
    if (!lease) return publicJob(storage.get(jobId) || latest);
    try {
      // Re-check after acquiring the lease to close the resume/cancel interleaving.
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status !== "paused") return publicJob(current);
      const running = { ...current, status: "running", pendingApproval: false, updatedAt: clock(),
        leaseToken: lease.token, fencingToken: lease.token };
      await audit("job.resume.started", running, "running", { fencingToken: lease.token });
      fencedSave(running, lease);
      let result;
      try {
        result = current.result?.pendingApprovalStep
          ? await executor.resume(jobId, { approvalProof })
          : await executor.execute({ ...current.plan, planId: jobId },
            { identityProof, idempotencyKey: jobId });
      } catch (error) {
        result = { status: "failed", error: error instanceof Error ? error.message : "resume_failed" };
      }
      const after = storage.get(jobId);
      if (!after || after.fencingToken !== lease.token || after.status !== "running") return publicJob(after || running);
      const updated = { ...after,
        status: result.status === "completed" ? "completed" : result.status === "paused" ? "paused"
          : result.status === "cancelled" ? "cancelled" : result.status === "uncertain" ? "uncertain" : "failed",
        pendingApproval: result.status === "paused", result, error: result.error || null, updatedAt: clock(),
      };
      try { await audit("job.lifecycle", updated, updated.status, { reason: "resume_result", fencingToken: lease.token }); fencedSave(updated, lease); } catch (error) {
        if (error.message === "stale_lease") return publicJob(storage.get(jobId) || after);
        throw error;
      }
      return publicJob(updated);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function cancel(jobId, identityProof) {
    await assertAuditReady();
    const initial = storage.get(jobId); if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.cancel", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = acquire(jobId);
    if (!lease) throw new Error("job_running");
    try {
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status === "running") throw new Error("job_running");
      if (!TERMINAL.has(current.status)) {
        const cancelled = { ...current, status: "cancelled", pendingApproval: false, updatedAt: clock(),
          leaseToken: lease.token, fencingToken: lease.token };
        await audit("job.lifecycle", cancelled, "cancelled");
        fencedSave(cancelled, lease);
        try { executor.cancel(jobId); } catch { /* no in-memory Executor job on this worker */ }
        return publicJob(cancelled);
      }
      return publicJob(current);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function retry(jobId, identityProof) {
    await assertAuditReady();
    const initial = storage.get(jobId); if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.retry", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = acquire(jobId);
    if (!lease) throw new Error("job_running");
    try {
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status !== "failed" || current.attempts >= maxAttempts) throw new Error("retry_limit_or_state");
      let safe = false;
      try { safe = await retrySafetyResolver(freeze(clone(current.plan))) === true; } catch { safe = false; }
      if (!safe) throw new Error("retry_not_idempotent_safe");
      const queued = { ...current, status: "queued", error: null, result: null, updatedAt: clock(),
        leaseToken: lease.token, fencingToken: lease.token };
      await audit("job.retry_requested", queued, "queued", { attempt: current.attempts + 1 });
      fencedSave(queued, lease);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
    return start(jobId, identityProof);
  }

  async function recover(jobId, identityProof) {
    await assertAuditReady();
    const initial = storage.get(jobId); if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.recover", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = acquire(jobId);
    if (!lease) return publicJob(storage.get(jobId) || latest);
    try {
      const current = storage.get(jobId);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status === "running") {
        // Fence the expired worker and fail closed; never replay uncertain side effects.
        const failed = { ...current, status: "uncertain", error: "recovery_uncertain_execution",
          updatedAt: clock(), leaseToken: lease.token, fencingToken: lease.token };
        await audit("job.recovered", failed, "uncertain", { reason: "uncertain_execution", fencingToken: lease.token });
        fencedSave(failed, lease);
        return publicJob(failed);
      }
      return publicJob(current);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function status(jobId, identityProof) {
    const initial = storage.get(jobId); if (!initial) return null;
    const actor = await authorize(identityProof, "job.status", initial);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    return publicJob(latest);
  }

  return Object.freeze({ create, start, pause, resume, cancel, retry, recover, status });
}
