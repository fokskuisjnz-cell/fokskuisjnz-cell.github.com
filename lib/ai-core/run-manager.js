import { createPlan } from "./planner.js";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const STATUSES = new Set(["queued", "running", "paused", "completed", "failed", "cancelled"]);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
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

/**
 * Deterministic in-memory adapter for tests only. Its synchronous lease methods
 * model atomic compare-and-set in one JS process; they are NOT distributed locks.
 */
export function createMockRunStorage() {
  const jobs = new Map();
  const idempotency = new Map();
  const leases = new Map();
  return Object.freeze({
    kind: "mock",
    get(jobId) { const item = jobs.get(jobId); return item ? clone(item) : null; },
    list() { return [...jobs.values()].map(clone); },
    create(record, key, fp) {
      const prior = idempotency.get(key);
      if (prior) {
        if (prior.fingerprint !== fp || prior.jobId !== record.jobId) {
          throw new Error("idempotency_conflict");
        }
        return { created: false, job: clone(jobs.get(prior.jobId)) };
      }
      if (jobs.has(record.jobId)) throw new Error("job_id_conflict");
      jobs.set(record.jobId, clone(record));
      idempotency.set(key, { jobId: record.jobId, fingerprint: fp });
      return { created: true, job: clone(record) };
    },
    save(record) {
      if (!jobs.has(record.jobId)) throw new Error("unknown_job");
      jobs.set(record.jobId, clone(record));
      return clone(record);
    },
    acquireLease(jobId, owner, now, ttlMs) {
      const current = leases.get(jobId);
      if (current && current.expiresAt > now) return null;
      const lease = { owner, token: (current?.token || 0) + 1, expiresAt: now + ttlMs };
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

/**
 * Run lifecycle coordinator. Storage and leases are injected adapters.
 * Every public mutation is authorized using a server-owned callback.
 */
export function createRunManager({
  storage, executor, resolveActor, authorizeTransition,
  workerId, clock = () => Date.now(), leaseTtlMs = 30_000,
  maxAttempts = 2, retrySafetyResolver = async () => false,
} = {}) {
  if (!storage || !["get", "list", "create", "save", "acquireLease", "getLease", "releaseLease"]
    .every((name) => typeof storage[name] === "function")) throw new TypeError("Run storage adapter is required");
  if (!executor || !["execute", "resume", "cancel", "getJob"].every((name) => typeof executor[name] === "function"))
    throw new TypeError("Trusted Executor is required");
  if (typeof resolveActor !== "function" || typeof authorizeTransition !== "function")
    throw new TypeError("Trusted actor and transition authorization adapters are required");
  if (typeof workerId !== "string" || !SAFE_ID.test(workerId)) throw new TypeError("Valid server workerId required");
  if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 100) throw new TypeError("leaseTtlMs must be at least 100ms");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new TypeError("maxAttempts must be between 1 and 3");
  if (typeof retrySafetyResolver !== "function") throw new TypeError("Trusted retrySafetyResolver required");

  async function authorize(identityProof, action, job) {
    let actor;
    try { actor = await resolveActor(identityProof); } catch { throw new Error("unauthorized"); }
    if (!actor || actor.active !== true || typeof actor.id !== "string" || !SAFE_ID.test(actor.id))
      throw new Error("unauthorized");
    let allowed = false;
    try { allowed = await authorizeTransition(Object.freeze({
      actorId: actor.id, action, job: job ? freeze(clone(job)) : null,
    })) === true; } catch { allowed = false; }
    if (!allowed) throw new Error("unauthorized");
    return actor;
  }

  function publicJob(job) {
    const { identityProof, plan, fingerprint: fp, ...safe } = job;
    return freeze(clone(safe));
  }

  async function create({ jobId, idempotencyKey, plan: proposal, identityProof } = {}) {
    if (!SAFE_ID.test(jobId || "") || typeof idempotencyKey !== "string" ||
        !SAFE_ID.test(idempotencyKey) || typeof identityProof !== "string" || !identityProof)
      throw new TypeError("jobId, idempotencyKey and identityProof are required");
    const actor = await authorize(identityProof, "job.create", null);
    const plan = createPlan({ ...proposal, planId: jobId });
    const fp = fingerprint(plan);
    const now = clock();
    const record = {
      jobId, actorId: actor.id, identityProof, plan: clone(plan), fingerprint: fp,
      status: "queued", attempts: 0, createdAt: now, updatedAt: now,
      error: null, result: null, pendingApproval: false, leaseToken: null,
    };
    const outcome = storage.create(record, actor.id + ":" + idempotencyKey, fp);
    if (outcome.job.actorId !== actor.id) throw new Error("unauthorized");
    return Object.freeze({ created: outcome.created, job: publicJob(outcome.job) });
  }

  async function start(jobId, identityProof) {
    const job = storage.get(jobId);
    if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.start", job);
    if (job.actorId !== actor.id) throw new Error("unauthorized");
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "queued") return publicJob(latest);
    const now = clock();
    const lease = storage.acquireLease(jobId, workerId, now, leaseTtlMs);
    if (!lease) return publicJob(storage.get(jobId) || latest);
    const leasedJob = storage.get(jobId);
    if (!leasedJob || leasedJob.status !== "queued") {
      storage.releaseLease(jobId, workerId, lease.token);
      return publicJob(leasedJob || latest);
    }
    Object.assign(job, leasedJob);
    job.status = "running"; job.attempts += 1; job.updatedAt = now; job.leaseToken = lease.token;
    storage.save(job);
    try {
      const result = await executor.execute({ ...job.plan, planId: job.jobId + (job.attempts > 1 ? ":retry:" + job.attempts : "") },
        { identityProof: job.identityProof, idempotencyKey: job.jobId });
      job.status = result.status === "completed" ? "completed"
        : result.status === "paused" ? "paused"
        : result.status === "cancelled" ? "cancelled"
        : result.status === "failed" || result.status === "denied" ? "failed" : "failed";
      job.pendingApproval = job.status === "paused";
      job.result = result;
      job.error = result.error || null;
      job.updatedAt = clock();
      storage.save(job);
      return publicJob(job);
    } catch (error) {
      job.status = "failed"; job.error = error instanceof Error ? error.message : "execution_failed";
      job.updatedAt = clock(); storage.save(job); return publicJob(job);
    } finally {
      storage.releaseLease(jobId, workerId, lease.token);
    }
  }

  async function pause(jobId, identityProof) {
    const job = storage.get(jobId); if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.pause", job);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "queued" || (storage.getLease(jobId)?.expiresAt || 0) > clock())
      throw new Error("job_not_paused_safe_state");
    Object.assign(job, latest);
    job.status = "paused"; job.pendingApproval = false; job.updatedAt = clock();
    storage.save(job); return publicJob(job);
  }

  async function resume(jobId, identityProof, approvalProof) {
    const job = storage.get(jobId); if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.resume", job);
    if (job.actorId !== actor.id) throw new Error("unauthorized");
    if (job.status !== "paused") throw new Error("job_not_paused");
    const now = clock(), lease = storage.acquireLease(jobId, workerId, now, leaseTtlMs);
    if (!lease) return publicJob(job);
    job.status = "running"; job.pendingApproval = false; job.updatedAt = now; job.leaseToken = lease.token;
    storage.save(job);
    try {
      const result = job.result?.pendingApprovalStep
        ? await executor.resume(job.jobId, { approvalProof })
        : await executor.execute({ ...job.plan, planId: job.jobId }, { identityProof: job.identityProof });
      job.status = result.status === "completed" ? "completed" : result.status === "paused" ? "paused"
        : result.status === "cancelled" ? "cancelled" : "failed";
      job.pendingApproval = job.status === "paused"; job.result = result; job.error = result.error || null;
      job.updatedAt = clock(); storage.save(job); return publicJob(job);
    } catch (error) {
      job.status = "failed"; job.error = error instanceof Error ? error.message : "resume_failed";
      job.updatedAt = clock(); storage.save(job); return publicJob(job);
    } finally { storage.releaseLease(jobId, workerId, lease.token); }
  }

  async function cancel(jobId, identityProof) {
    const job = storage.get(jobId); if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.cancel", job);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status === "running" || (storage.getLease(jobId)?.expiresAt || 0) > clock())
      throw new Error("job_running");
    Object.assign(job, latest);
    if (!TERMINAL.has(job.status)) {
      try { executor.cancel(job.jobId); } catch { /* queued run may not exist in this worker */ }
      job.status = "cancelled"; job.pendingApproval = false; job.updatedAt = clock(); storage.save(job);
    }
    return publicJob(job);
  }

  async function retry(jobId, identityProof) {
    const job = storage.get(jobId); if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.retry", job);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    Object.assign(job, latest);
    if (job.status !== "failed" || job.attempts >= maxAttempts) throw new Error("retry_limit_or_state");
    let safe = false;
    try { safe = await retrySafetyResolver(freeze(clone(job.plan))) === true; } catch { safe = false; }
    if (!safe) throw new Error("retry_not_idempotent_safe");
    job.status = "queued"; job.error = null; job.result = null; job.updatedAt = clock();
    storage.save(job);
    return start(jobId, identityProof);
  }

  async function recover(jobId, identityProof) {
    const job = storage.get(jobId); if (!job) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.recover", job);
    const latest = storage.get(jobId);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    Object.assign(job, latest);
    const lease = storage.getLease(jobId), now = clock();
    if (lease && lease.expiresAt > now) return publicJob(job);
    if (job.status === "running") {
      // An expired lease cannot prove whether an external side effect happened.
      // Fail closed; never replay an uncertain in-flight handler.
      job.status = "failed"; job.error = "recovery_uncertain_execution";
      job.updatedAt = now; job.leaseToken = null; storage.save(job);
    }
    return publicJob(job);
  }

  async function status(jobId, identityProof) {
    const job = storage.get(jobId); if (!job) return null;
    const actor = await authorize(identityProof, "job.status", job);
    if (job.actorId !== actor.id) throw new Error("unauthorized");
    return publicJob(job);
  }

  return Object.freeze({ create, start, pause, resume, cancel, retry, recover, status });
}
