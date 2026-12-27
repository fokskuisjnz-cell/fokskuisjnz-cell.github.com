import { createPlan } from "./planner.js";
import { isTrustedAuditAdapter } from "./audit-log.js";
import { assertProductionRunStorage } from "./d1-run-storage.js";
import { isTrustedProductionActorContext } from "./trusted-identity.js";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const TERMINAL = new Set(["completed", "failed", "cancelled", "uncertain"]);
const clone = (value) => value == null ? value : structuredClone(value);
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
const leaseToken = (lease) => lease?.fencing_token ?? lease?.token ?? null;
const storageError = (error) => {
  if (error && typeof error === "object" && !error.category) {
    const code = String(error.code || error.message || "");
    error.category = /optimistic_lock|version_conflict|stale_fencing|stale_lease/.test(code)
      ? "conflict" : /untrusted|unauthorized|tenant|owner/.test(code)
        ? "authorization" : /d1|storage|transaction|database|batch/.test(code)
          ? "unavailable" : "storage";
  }
  return error;
};

/** Legacy in-memory adapter retained for isolated unit tests; never Production-ready. */
export function createMockRunStorage() {
  const jobs = new Map(), idempotency = new Map(), leases = new Map(), generations = new Map();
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
      const stored = { ...clone(record), version: 1 };
      jobs.set(record.jobId, stored); idempotency.set(key, { jobId: record.jobId, fingerprint: fp });
      return { created: true, job: clone(stored) };
    },
    save(record) {
      const current = jobs.get(record.jobId);
      if (!current) throw new Error("unknown_job");
      const next = { ...clone(record), version: (current.version || 1) + 1 };
      jobs.set(record.jobId, next); return clone(next);
    },
    saveFenced(record, owner, token, now) {
      const lease = leases.get(record.jobId), current = jobs.get(record.jobId);
      if (!lease || lease.owner !== owner || lease.token !== token || lease.expiresAt <= now ||
          record.leaseToken !== token || record.fencingToken !== token) throw new Error("stale_lease");
      if (!current) throw new Error("unknown_job");
      const next = { ...clone(record), version: (current.version || 1) + 1 };
      jobs.set(record.jobId, next); return clone(next);
    },
    acquireLease(jobId, owner, now, ttlMs) {
      const current = leases.get(jobId);
      if (current && current.expiresAt > now) return null;
      const token = (generations.get(jobId) || 0) + 1;
      generations.set(jobId, token);
      const lease = { owner, token, expiresAt: now + ttlMs };
      leases.set(jobId, lease); return Object.freeze({ ...lease });
    },
    renewLease(jobId, owner, token, now, ttlMs) {
      const current = leases.get(jobId);
      if (!current || current.owner !== owner || current.token !== token || current.expiresAt <= now) return null;
      const next = { ...current, expiresAt: now + ttlMs }; leases.set(jobId, next); return Object.freeze({ ...next });
    },
    getLease(jobId) { const lease = leases.get(jobId); return lease ? Object.freeze({ ...lease }) : null; },
    releaseLease(jobId, owner, token) {
      const current = leases.get(jobId);
      if (!current || current.owner !== owner || current.token !== token) return false;
      leases.delete(jobId); return true;
    },
    reconcileExpiredLeases(_actor, now) {
      return [...leases.entries()].filter(([, lease]) => lease.expiresAt <= now)
        .map(([jobId, lease]) => ({ jobId, status: jobs.get(jobId)?.status, version: jobs.get(jobId)?.version, fencing_token: lease.token, expires_at: lease.expiresAt }));
    },
  });
}

export function createRunManager({
  storage, executor, resolveActor, authorizeTransition, workerId,
  clock = () => Date.now(), leaseTtlMs = 30_000, maxAttempts = 2,
  retrySafetyResolver = async () => false, auditLog, mode = "execution",
} = {}) {
  if (!["execution", "test"].includes(mode)) throw new TypeError("Run Manager mode must be execution or test");
  if (mode === "execution") {
    if (!isTrustedAuditAdapter(auditLog) || typeof auditLog.assertReady !== "function")
      throw new TypeError("Execution Mode requires a Trusted Audit Adapter");
  }
  if (mode === "test" && auditLog && typeof auditLog.append !== "function")
    throw new TypeError("Test Audit Log must expose append");
  if (!storage || !["get", "list", "create", "saveFenced", "acquireLease", "getLease", "releaseLease"]
    .every((name) => typeof storage[name] === "function")) throw new TypeError("Async fenced run storage adapter is required");
  if (!executor || !["execute", "resume", "cancel", "getJob"].every((name) => typeof executor[name] === "function"))
    throw new TypeError("Trusted Executor is required");
  if (typeof resolveActor !== "function" || typeof authorizeTransition !== "function")
    throw new TypeError("Trusted actor and transition authorization adapters are required");
  if (typeof workerId !== "string" || !SAFE_ID.test(workerId)) throw new TypeError("Valid server workerId required");
  if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 100) throw new TypeError("leaseTtlMs must be at least 100ms");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new TypeError("maxAttempts must be between 1 and 3");
  if (typeof retrySafetyResolver !== "function") throw new TypeError("Trusted retrySafetyResolver required");
  if (auditLog && typeof auditLog.append !== "function") throw new TypeError("Trusted Audit Log required");

  const durable = storage.interfaceVersion === 2;
  async function resolveTrusted(identityProof) {
    let actor;
    try { actor = await resolveActor(identityProof); } catch { throw new Error("unauthorized"); }
    if (!actor || actor.active !== true || typeof actor.id !== "string" || !SAFE_ID.test(actor.id))
      throw new Error("unauthorized");
    if (mode === "execution" && !isTrustedProductionActorContext(actor))
      throw new Error("untrusted_or_stale_actor_context");
    if (durable && (!SAFE_ID.test(actor.tenantId || "") || !actor.tenantId))
      throw new Error("untrusted_or_stale_actor_context");
    return actor;
  }
  async function authorize(identityProof, action, job) {
    const actor = await resolveTrusted(identityProof);
    let allowed = false;
    try {
      allowed = await authorizeTransition(Object.freeze({
        actorId: actor.id, tenantId: actor.tenantId ?? null, actorContext: actor,
        action, job: job ? freeze(clone(job)) : null,
      })) === true;
    } catch { allowed = false; }
    if (!allowed) throw new Error("unauthorized");
    return actor;
  }
  function publicJob(job) {
    if (!job) return null;
    const { plan, fingerprint: fp, identityProof, plan_json, result_json, error_message, ...safe } = job;
    return freeze(clone(safe));
  }
  async function read(jobId, actor) {
    try { return durable ? await storage.get(jobId, actor) : await storage.get(jobId); }
    catch (error) { throw storageError(error); }
  }
  async function listStored(actor, options = {}) {
    if (mode === "execution") assertProductionRunStorage(storage);
    try { return durable ? await storage.list(actor, options) : await storage.list(); }
    catch (error) { throw storageError(error); }
  }
  async function createStored(record, key, fp, actor) {
    if (mode === "execution") assertProductionRunStorage(storage);
    try {
      return durable
        ? await storage.create({ record, idempotencyKey: key, fingerprint: fp, actorContext: actor })
        : await storage.create(record, key, fp);
    } catch (error) { throw storageError(error); }
  }
  async function acquire(jobId, actor) {
    try {
      return durable
        ? await storage.acquireLease({ jobId, actorContext: actor, workerId, now: clock(), ttlMs: leaseTtlMs })
        : await storage.acquireLease(jobId, workerId, clock(), leaseTtlMs);
    } catch (error) { throw storageError(error); }
  }
  async function saveFenced(job, lease, actor, expectedVersion) {
    if (mode === "execution") assertProductionRunStorage(storage);
    const token = leaseToken(lease);
    if (!Number.isSafeInteger(token) || token < 1) throw new Error("invalid_fencing_token");
    job.leaseToken = token; job.fencingToken = token;
    try {
      if (durable) {
        return await storage.saveFenced({
          jobId: job.jobId, actorContext: actor, workerId, fencingToken: token,
          expectedVersion, patch: {
            status: job.status, result: job.result, errorCode: job.errorCode ?? null,
            errorMessage: job.error ?? null, attempts: job.attempts,
            pendingApproval: job.pendingApproval, completedAt: job.completedAt ?? null,
          }, now: clock(),
        });
      }
      return await storage.saveFenced(job, workerId, token, clock());
    } catch (error) { throw storageError(error); }
  }
  async function release(jobId, lease, actor) {
    const token = leaseToken(lease);
    try {
      return durable
        ? await storage.releaseLease({ jobId, actorContext: actor, workerId, fencingToken: token })
        : await storage.releaseLease(jobId, workerId, token);
    } catch (error) { throw storageError(error); }
  }
  async function assertAuditReady() {
    if (mode === "execution" || typeof auditLog?.assertReady === "function") await auditLog.assertReady();
  }
  async function audit(type, job, decision, details = {}) {
    await assertAuditReady();
    if (auditLog) await auditLog.append({
      type, actorId: job?.actorId, tenantId: job?.tenantId,
      jobId: job?.jobId, decision, details,
    });
  }
  function expectedVersion(job) {
    if (!Number.isSafeInteger(job?.version) || job.version < 1) throw new Error("invalid_storage_version");
    return job.version;
  }
  async function fencedTransition(job, lease, actor, expected, eventType, decision, details = {}) {
    await audit(eventType, job, decision, details);
    return saveFenced(job, lease, actor, expectedVersion(expected));
  }
  function statusFromResult(result) {
    if (result?.status === "completed") return "completed";
    if (result?.status === "paused") return "paused";
    if (result?.status === "cancelled") return "cancelled";
    if (result?.status === "uncertain") return "uncertain";
    if (result?.status === "denied") return "failed";
    return "failed";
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
      jobId, actorId: actor.id, ...(actor.tenantId ? { tenantId: actor.tenantId } : {}),
      plan: clone(plan), fingerprint: fp, status: "queued", attempts: 0,
      maxAttempts, createdAt: now, updatedAt: now, error: null, errorCode: null,
      result: null, pendingApproval: false, leaseToken: null, fencingToken: 0,
    };
    await audit("job.create.requested", record, "authorized");
    const outcome = await createStored(record, actor.id + ":" + idempotencyKey, fp, actor);
    if (!outcome?.job || outcome.job.actorId !== actor.id ||
        (actor.tenantId && outcome.job.tenantId !== actor.tenantId)) throw new Error("unauthorized");
    return Object.freeze({ created: outcome.created, job: publicJob(outcome.job) });
  }

  async function runWithLease(jobId, identityProof, actor, lease, current, operation, approvalProof) {
    const token = leaseToken(lease);
    let result;
    try {
      const running = { ...current, status: "running", pendingApproval: false,
        attempts: operation === "start" ? current.attempts + 1 : current.attempts,
        updatedAt: clock(), leaseToken: token, fencingToken: token };
      const persisted = await fencedTransition(running, lease, actor, current, operation === "resume" ? "job.resume.started" : "job.started",
        "running", { attempt: running.attempts, fencingToken: token });
      const plan = clone(current.plan);
      plan.planId = operation === "start" && running.attempts > 1
        ? jobId + ":retry:" + running.attempts : jobId;
      try {
        if (operation === "resume" && current.result?.pendingApprovalStep) {
          const existing = await executor.getJob(jobId);
          if (!existing && typeof executor.restore === "function") {
            await executor.restore(jobId, { plan: current.plan, checkpoint: current.result, identityProof, idempotencyKey: jobId });
          }
          result = await executor.resume(jobId, { approvalProof, identityProof });
        } else {
          result = await executor.execute(plan, { identityProof, idempotencyKey: jobId });
        }
      } catch (error) {
        // A thrown executor error may follow an external side effect; never assume it is safe to replay.
        result = { status: "uncertain", error: error instanceof Error ? error.message : "execution_outcome_unknown" };
      }
      const after = await read(jobId, actor);
      if (!after || after.fencingToken !== token || after.status !== "running") return publicJob(after || persisted);
      const finalStatus = statusFromResult(result);
      const updated = { ...after, status: finalStatus, pendingApproval: finalStatus === "paused",
        result: clone(result), error: result?.error || null, errorCode: result?.errorCode || null,
        updatedAt: clock(), completedAt: TERMINAL.has(finalStatus) ? clock() : null,
        leaseToken: token, fencingToken: token };
      try {
        return publicJob(await fencedTransition(updated, lease, actor, after, "job.lifecycle", finalStatus,
          { fencingToken: token, operation }));
      } catch (error) {
        if (error?.category === "conflict" || /stale_fencing|optimistic_lock/.test(error?.message || "")) {
          const latest = await read(jobId, actor);
          return publicJob(latest);
        }
        throw error;
      }
    } finally {
      await release(jobId, lease, actor);
    }
  }

  async function start(jobId, identityProof) {
    await assertAuditReady();
    const initial = await read(jobId, await resolveTrusted(identityProof));
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.start", initial);
    const latest = await read(jobId, actor);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "queued") return publicJob(latest);
    const lease = await acquire(jobId, actor);
    if (!lease) return publicJob(await read(jobId, actor) || latest);
    const current = await read(jobId, actor);
    if (!current || current.actorId !== actor.id) { await release(jobId, lease, actor); throw new Error("unauthorized"); }
    if (current.status !== "queued") { await release(jobId, lease, actor); return publicJob(current); }
    return runWithLease(jobId, identityProof, actor, lease, current, "start");
  }

  async function pause(jobId, identityProof) {
    await assertAuditReady();
    const initial = await read(jobId, await resolveTrusted(identityProof));
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.pause", initial);
    const latest = await read(jobId, actor);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = await acquire(jobId, actor);
    if (!lease) throw new Error("job_not_paused_safe_state");
    try {
      const current = await read(jobId, actor);
      if (!current || current.status !== "queued" || current.actorId !== actor.id) throw new Error("job_not_paused_safe_state");
      const paused = { ...current, status: "paused", pendingApproval: false, updatedAt: clock(),
        leaseToken: leaseToken(lease), fencingToken: leaseToken(lease) };
      return publicJob(await fencedTransition(paused, lease, actor, current, "job.lifecycle", "paused", { reason: "operator_pause" }));
    } finally { await release(jobId, lease, actor); }
  }

  async function resume(jobId, identityProof, approvalProof) {
    await assertAuditReady();
    const initial = await read(jobId, await resolveTrusted(identityProof));
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.resume", initial);
    const latest = await read(jobId, actor);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    if (latest.status !== "paused") {
      if (latest.status === "cancelled" || latest.status === "running") return publicJob(latest);
      throw new Error("job_not_paused");
    }
    const lease = await acquire(jobId, actor);
    if (!lease) return publicJob(await read(jobId, actor) || latest);
    const current = await read(jobId, actor);
    if (!current || current.actorId !== actor.id) { await release(jobId, lease, actor); throw new Error("unauthorized"); }
    if (current.status !== "paused") { await release(jobId, lease, actor); return publicJob(current); }
    return runWithLease(jobId, identityProof, actor, lease, current, "resume", approvalProof);
  }

  async function cancel(jobId, identityProof) {
    await assertAuditReady();
    const initial = await read(jobId, await resolveTrusted(identityProof));
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.cancel", initial);
    const latest = await read(jobId, actor);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = await acquire(jobId, actor);
    if (!lease) throw new Error("job_running");
    try {
      const current = await read(jobId, actor);
      if (!current || current.actorId !== actor.id) throw new Error("unauthorized");
      if (current.status === "running") throw new Error("job_running");
      if (!TERMINAL.has(current.status)) {
        const cancelled = { ...current, status: "cancelled", pendingApproval: false, updatedAt: clock(),
          leaseToken: leaseToken(lease), fencingToken: leaseToken(lease), completedAt: clock() };
        const saved = await fencedTransition(cancelled, lease, actor, current, "job.lifecycle", "cancelled");
        try { await executor.cancel(jobId); } catch { /* Durable cancelled state remains authoritative. */ }
        return publicJob(saved);
      }
      return publicJob(current);
    } finally { await release(jobId, lease, actor); }
  }

  async function retry(jobId, identityProof) {
    await assertAuditReady();
    const initial = await read(jobId, await resolveTrusted(identityProof));
    if (!initial) throw new Error("unknown_job");
    const actor = await authorize(identityProof, "job.retry", initial);
    const latest = await read(jobId, actor);
    if (!latest || latest.actorId !== actor.id) throw new Error("unauthorized");
    const lease = await acquire(jobId, actor);
    if (!lease) throw new Error("job_running");
    try {
      const current = await read(jobId, actor);
      if (!current || current.status !== "failed" || current.attempts >= maxAttempts) throw new Error("retry_limit_or_state");
      let safe = false;
      try { safe = await retrySafetyResolver(freeze(clone(current.plan))) === true; } catch { safe = false; }
      if (!safe) throw new Error("retry_not_idempotent_safe");
      const queued = { ...current, status: "queued", error: null, errorCode: null, result: null,
        updatedAt: clock(), leaseToken: leaseToken(lease), fencingToken: leaseToken(lease), completedAt: null };
      await fencedTransition(queued, lease, actor, current, "job.retry_requested", "queued", { attempt: current.attempts + 1 });
    } finally { await release(jobId, lease, actor); }
    return start(jobId, identityProof);
  }

  async function renewLease(jobId, identityProof) {
    await assertAuditReady();
    const actor = await resolveTrusted(identityProof);
    const initial = await read(jobId, actor);
    if (!initial) throw new Error("unknown_job");
    await authorize(identityProof, "job.lease.renew", initial);
    const lease = durable ? await storage.getLease(jobId, actor) : await storage.getLease(jobId);
    if (!lease) return Object.freeze({ renewed: false, reason: "lease_missing" });
    const owner = durable ? lease.worker_id : lease.owner;
    const token = durable ? lease.fencing_token : lease.token;
    if (owner !== workerId) throw new Error("lease_not_owned_by_worker");
    try {
      const renewed = durable
        ? await storage.renewLease({ jobId, actorContext: actor, workerId, fencingToken: token, now: clock(), ttlMs: leaseTtlMs })
        : await storage.renewLease(jobId, workerId, token, clock(), leaseTtlMs);
      return Object.freeze({ renewed: true, expiresAt: durable ? renewed.expires_at : renewed.expiresAt, fencingToken: token });
    } catch (error) { throw storageError(error); }
  }

  async function recover(jobId, identityProof) {
    await assertAuditReady();
    const actor = await resolveTrusted(identityProof);
    const initial = await read(jobId, actor);
    if (!initial) throw new Error("unknown_job");
    await authorize(identityProof, "job.recover", initial);
    const expired = durable
      ? await storage.reconcileExpiredLeases(actor, clock(), 100)
      : await storage.reconcileExpiredLeases(actor, clock());
    if (!expired.some((entry) => entry.jobId === jobId || entry.job_id === jobId)) {
      const current = await read(jobId, actor);
      return publicJob(current);
    }
    const lease = await acquire(jobId, actor);
    if (!lease) return publicJob(await read(jobId, actor));
    try {
      const current = await read(jobId, actor);
      if (!current) throw new Error("unknown_job");
      if (current.status === "running") {
        const uncertain = { ...current, status: "uncertain", error: "recovery_uncertain_execution",
          errorCode: "uncertain_execution", updatedAt: clock(), completedAt: clock(),
          leaseToken: leaseToken(lease), fencingToken: leaseToken(lease) };
        return publicJob(await fencedTransition(uncertain, lease, actor, current, "job.recovered", "uncertain",
          { reason: "expired_lease_no_replay", fencingToken: leaseToken(lease) }));
      }
      return publicJob(current);
    } finally { await release(jobId, lease, actor); }
  }

  async function status(jobId, identityProof) {
    const actor = await resolveTrusted(identityProof);
    const initial = await read(jobId, actor);
    if (!initial) return null;
    const authorizedActor = await authorize(identityProof, "job.status", initial);
    const latest = await read(jobId, authorizedActor);
    if (!latest || latest.actorId !== authorizedActor.id) throw new Error("unauthorized");
    return publicJob(latest);
  }

  async function list(identityProof, options = {}) {
    const actor = await resolveTrusted(identityProof);
    await authorize(identityProof, "job.list", null);
    const records = await listStored(actor, options);
    return freeze(records.map(publicJob));
  }

  return Object.freeze({ create, start, pause, resume, cancel, retry, recover, status, list, renewLease });
}
