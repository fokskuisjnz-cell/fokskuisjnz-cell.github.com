import {
  isTrustedActorContext,
  isTrustedProductionActorContext,
  validateTrustedActorContext,
} from "./trusted-identity.js";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const MOCK_ADAPTERS = new WeakSet();
const PRODUCTION_ADAPTERS = new WeakSet();
const cloneJson = (value) => JSON.stringify(value ?? null);
const parseJson = (value) => value == null ? null : JSON.parse(value);
const changes = (result) => Number(result?.meta?.changes ?? 0);
const row = (result) => result?.results?.[0] ?? null;
function hydrate(record) {
  if (!record) return null;
  return { ...record, jobId:record.job_id, actorId:record.actor_id, tenantId:record.tenant_id,
    resourceType:record.resource_type, resourceId:record.resource_id, plan:parseJson(record.plan_json),
    result:parseJson(record.result_json), errorCode:record.error_code, error:record.error_message,
    attempts:record.attempts, maxAttempts:record.max_attempts, leaseGeneration:record.lease_generation,
    fencingToken:record.fencing_token, pendingApproval:record.pending_approval===1 || record.pending_approval===true,
    createdAt:record.created_at, updatedAt:record.updated_at, completedAt:record.completed_at };
}
const assertId = (value, name) => {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new TypeError(name + " is invalid");
};
const assertDb = (db) => {
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new TypeError("D1 database with prepare() and batch() is required");
  }
};
async function trustedScope(actorContext, production = false) {
  const trusted = production ? isTrustedProductionActorContext(actorContext) : isTrustedActorContext(actorContext);
  if (!trusted || !(await validateTrustedActorContext(actorContext))) throw new Error("untrusted_or_stale_actor_context");
  assertId(actorContext.id, "actorId");
  assertId(actorContext.tenantId, "tenantId");
  return { actorId: actorContext.id, tenantId: actorContext.tenantId };
}
function bind(db, sql, values = []) {
  return db.prepare(sql).bind(...values);
}
function assertOne(result, code = "optimistic_lock_conflict") {
  if (changes(result) !== 1) throw new Error(code);
}

/** Production D1 adapter. It is intentionally unusable with Test Actor Contexts. */
export function createD1RunStorage({ db, clock = () => Date.now() } = {}) {
  assertDb(db);
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  const adapter = {
    kind: "d1",
    interfaceVersion: 2,
    async get(jobId, actorContext) {
      assertId(jobId, "jobId");
      const scope = await trustedScope(actorContext, true);
      const result = await bind(db,
        "SELECT * FROM ai_jobs WHERE job_id = ? AND tenant_id = ? AND actor_id = ?",
        [jobId, scope.tenantId, scope.actorId]).all();
      return hydrate(row(result));
    },
    async list(actorContext, { status, limit = 50 } = {}) {
      const scope = await trustedScope(actorContext, true);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be 1..100");
      if (status !== undefined && !["queued","running","paused","completed","failed","cancelled","uncertain"].includes(status)) {
        throw new TypeError("invalid status");
      }
      const sql = status
        ? "SELECT * FROM ai_jobs WHERE tenant_id = ? AND actor_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?"
        : "SELECT * FROM ai_jobs WHERE tenant_id = ? AND actor_id = ? ORDER BY updated_at DESC LIMIT ?";
      const values = status ? [scope.tenantId, scope.actorId, status, limit] : [scope.tenantId, scope.actorId, limit];
      return ((await bind(db, sql, values).all()).results || []).map(hydrate);
    },
    async create({ record, idempotencyKey, fingerprint, actorContext }) {
      const scope = await trustedScope(actorContext, true);
      assertId(record?.jobId, "jobId"); assertId(idempotencyKey, "idempotencyKey");
      if (!record || record.actorId !== scope.actorId || record.tenantId !== scope.tenantId ||
          typeof fingerprint !== "string" || !fingerprint) throw new Error("actor_tenant_binding_mismatch");
      const now = clock();
      const steps = Array.isArray(record.plan?.steps) ? record.plan.steps : [];
      const statements = [
        bind(db, `INSERT INTO ai_jobs
          (job_id,tenant_id,actor_id,resource_type,resource_id,status,goal,plan_json,result_json,error_code,error_message,
           attempts,max_attempts,lease_generation,fencing_token,version,created_at,updated_at,completed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,1,?,?,NULL)`,
          [record.jobId,scope.tenantId,scope.actorId,record.resourceType ?? null,record.resourceId ?? null,
           record.status || "queued",record.plan.goal,cloneJson(record.plan),null,null,null,
           record.attempts || 0,record.maxAttempts || 2,record.createdAt || now,record.updatedAt || now]),
        ...steps.map((step, ordinal) => bind(db,
          `INSERT INTO ai_job_steps(job_id,tenant_id,actor_id,step_id,ordinal,tool_name,input_json,status,attempts,version,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,'pending',0,1,?,?)`,
          [record.jobId,scope.tenantId,scope.actorId,step.id,ordinal,step.tool,cloneJson(step.input),now,now])),
        bind(db,
          "INSERT INTO ai_idempotency(tenant_id,actor_id,idempotency_key,request_fingerprint,job_id,created_at) VALUES(?,?,?,?,?,?)",
          [scope.tenantId,scope.actorId,idempotencyKey,fingerprint,record.jobId,now]),
        bind(db,
          "INSERT INTO ai_job_events(event_id,job_id,tenant_id,actor_id,event_type,from_status,to_status,job_version,fencing_token,payload_json,created_at) VALUES(?,?,?,?,? ,NULL,?,1,0,?,?)",
          [record.jobId + ":created",record.jobId,scope.tenantId,scope.actorId,"job.created",record.status || "queued",cloneJson({}),now]),
      ];
      try {
        const results = await db.batch(statements);
        if (!Array.isArray(results) || results.length !== statements.length) throw new Error("d1_batch_incomplete");
        results.forEach((result, index) => assertOne(result, index === 0 ? "job_id_conflict" : "job_create_incomplete"));
        return { created: true, job: await adapter.get(record.jobId, actorContext) };
      } catch (error) {
        const prior = await bind(db,
          "SELECT request_fingerprint,job_id FROM ai_idempotency WHERE tenant_id=? AND actor_id=? AND idempotency_key=?",
          [scope.tenantId,scope.actorId,idempotencyKey]).first();
        if (prior) {
          if (prior.request_fingerprint !== fingerprint || prior.job_id !== record.jobId) throw new Error("idempotency_conflict");
          return { created: false, job: await adapter.get(prior.job_id, actorContext) };
        }
        throw error;
      }
    },
    async transition({ jobId, actorContext, expectedVersion, expectedStatus, status, eventType, eventId, payload = {}, fencingToken = 0, patch = {} }) {
      const scope = await trustedScope(actorContext, true);
      assertId(jobId, "jobId"); assertId(eventId, "eventId");
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TypeError("expectedVersion is invalid");
      if (!["queued","running","paused","completed","failed","cancelled","uncertain"].includes(status)) throw new TypeError("invalid status");
      const current = await adapter.get(jobId, actorContext);
      if (!current) throw new Error("job_not_found");
      if (current.version !== expectedVersion || (expectedStatus && current.status !== expectedStatus)) throw new Error("optimistic_lock_conflict");
      const now = clock();
      const result = await db.batch([
        bind(db,`UPDATE ai_jobs SET status=?, result_json=?, error_code=?, error_message=?, attempts=?, fencing_token=?, version=version+1, updated_at=?, completed_at=?
          WHERE job_id=? AND tenant_id=? AND actor_id=? AND version=? AND status=?`,
          [status,patch.result === undefined ? current.result_json : cloneJson(patch.result),
           patch.errorCode ?? null,patch.errorMessage ?? null,patch.attempts ?? current.attempts,
           fencingToken,now,["completed","failed","cancelled","uncertain"].includes(status) ? now : null,
           jobId,scope.tenantId,scope.actorId,expectedVersion,current.status]),
        bind(db,`INSERT INTO ai_job_events(event_id,job_id,tenant_id,actor_id,event_type,from_status,to_status,job_version,fencing_token,payload_json,created_at)
          SELECT ?,?,?,?,?,?,?,?, ?,?,? WHERE EXISTS(
            SELECT 1 FROM ai_jobs WHERE job_id=? AND tenant_id=? AND actor_id=? AND version=? AND status=?)`,
          [eventId,jobId,scope.tenantId,scope.actorId,eventType,current.status,status,expectedVersion+1,
           fencingToken,cloneJson(payload),now,jobId,scope.tenantId,scope.actorId,expectedVersion+1,status]),
      ]);
      if (!Array.isArray(result) || result.length !== 2) throw new Error("d1_transaction_failed");
      assertOne(result[0], "optimistic_lock_conflict");
      assertOne(result[1], "job_event_not_committed");
      return adapter.get(jobId, actorContext);
    },
    async acquireLease({ jobId, actorContext, workerId, now = clock(), ttlMs }) {
      const scope = await trustedScope(actorContext, true);
      assertId(jobId, "jobId"); assertId(workerId, "workerId");
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 100 || !Number.isFinite(now)) throw new TypeError("invalid lease timing");
      const result = await bind(db,`INSERT INTO ai_job_leases(job_id,tenant_id,actor_id,worker_id,generation,fencing_token,acquired_at,expires_at,version)
        SELECT job_id,tenant_id,actor_id,?,lease_generation+1,lease_generation+1,?,?,1 FROM ai_jobs
        WHERE job_id=? AND tenant_id=? AND actor_id=?
        ON CONFLICT(job_id) DO UPDATE SET worker_id=excluded.worker_id,generation=ai_job_leases.generation+1,
          fencing_token=ai_job_leases.fencing_token+1,acquired_at=excluded.acquired_at,expires_at=excluded.expires_at,
          version=ai_job_leases.version+1
        WHERE ai_job_leases.expires_at<=excluded.acquired_at
        RETURNING worker_id,generation,fencing_token,expires_at`,
        [workerId,now,now+ttlMs,jobId,scope.tenantId,scope.actorId]).all();
      const lease = row(result);
      if (!lease) return null;
      assertOne(result, "lease_generation_conflict");
      return lease;
    },
    async saveFenced({ jobId, actorContext, workerId, fencingToken, expectedVersion, patch = {}, now = clock() }) {
      const scope = await trustedScope(actorContext, true);
      assertId(jobId, "jobId"); assertId(workerId, "workerId");
      if (!Number.isSafeInteger(fencingToken) || fencingToken < 1 || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || !patch || typeof patch.status !== "string") throw new TypeError("invalid fencing/version/status");
      const current = await adapter.get(jobId, actorContext);
      if (!current) throw new Error("job_not_found");
      const nextVersion = expectedVersion + 1;
      const completedSteps = Array.isArray(patch.result?.completedSteps) ? patch.result.completedSteps : [];
      const pendingStep = patch.result?.pendingApprovalStep ?? null;
      const steps = Array.isArray(current.plan?.steps) ? current.plan.steps : [];
      const statements = [
        bind(db,`UPDATE ai_jobs SET status=?,result_json=?,error_code=?,error_message=?,attempts=?,fencing_token=?,pending_approval=?,version=version+1,updated_at=?,completed_at=? WHERE job_id=? AND tenant_id=? AND actor_id=? AND version=? AND EXISTS(SELECT 1 FROM ai_job_leases l WHERE l.job_id=ai_jobs.job_id AND l.tenant_id=ai_jobs.tenant_id AND l.actor_id=ai_jobs.actor_id AND l.worker_id=? AND l.fencing_token=? AND l.generation=? AND l.expires_at>?)`,
          [patch.status,patch.result === undefined ? current.result_json : cloneJson(patch.result),patch.errorCode ?? null,patch.errorMessage ?? null,patch.attempts ?? current.attempts,fencingToken,patch.pendingApproval ? 1 : 0,now,patch.completedAt ?? null,jobId,scope.tenantId,scope.actorId,expectedVersion,workerId,fencingToken,fencingToken,now]),
        bind(db,`INSERT INTO ai_job_events(event_id,job_id,tenant_id,actor_id,event_type,from_status,to_status,job_version,fencing_token,payload_json,created_at) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE job_id=? AND tenant_id=? AND actor_id=? AND version=? AND status=?)`,
          [jobId+":v"+nextVersion+":f"+fencingToken,jobId,scope.tenantId,scope.actorId,"job."+patch.status,current.status,patch.status,nextVersion,fencingToken,cloneJson({errorCode:patch.errorCode??null}),now,jobId,scope.tenantId,scope.actorId,nextVersion,patch.status]),
        ...steps.map((step) => bind(db,`UPDATE ai_job_steps SET status=?,result_json=?,error_code=?,version=version+1,updated_at=? WHERE job_id=? AND tenant_id=? AND actor_id=? AND step_id=?`,
          [completedSteps.includes(step.id) ? "completed" : pendingStep === step.id ? "paused" : patch.status === "uncertain" && patch.result?.currentStep === step.id ? "uncertain" : patch.status === "failed" && patch.result?.currentStep === step.id ? "failed" : "pending",completedSteps.includes(step.id) ? cloneJson(patch.result?.results?.[step.id]) : null,patch.errorCode ?? null,now,jobId,scope.tenantId,scope.actorId,step.id])),
      ];
      const results = await db.batch(statements);
      if (!Array.isArray(results) || results.length !== statements.length) throw new Error("d1_transaction_failed");
      results.forEach((result,index)=>assertOne(result,index===0?"stale_fencing_token_or_version":index===1?"job_event_not_committed":"job_step_update_failed"));
      return adapter.get(jobId, actorContext);
    },
    async renewLease({ jobId, actorContext, workerId, fencingToken, now = clock(), ttlMs }) {
      const scope = await trustedScope(actorContext, true);
      assertId(jobId,"jobId"); assertId(workerId,"workerId");
      if (!Number.isSafeInteger(fencingToken) || fencingToken < 1 || !Number.isSafeInteger(ttlMs) || ttlMs < 100) throw new TypeError("invalid lease renewal");
      const result = await bind(db,`UPDATE ai_job_leases SET expires_at=?,version=version+1 WHERE job_id=? AND tenant_id=? AND actor_id=? AND worker_id=? AND fencing_token=? AND generation=? AND expires_at>?`,
        [now+ttlMs,jobId,scope.tenantId,scope.actorId,workerId,fencingToken,fencingToken,now]).run();
      assertOne(result,"stale_lease");
      return adapter.getLease(jobId,actorContext);
    },
    async getLease(jobId, actorContext) {
      const scope = await trustedScope(actorContext, true);
      return bind(db,"SELECT * FROM ai_job_leases WHERE job_id=? AND tenant_id=? AND actor_id=?",
        [jobId,scope.tenantId,scope.actorId]).first();
    },
    async releaseLease({ jobId, actorContext, workerId, fencingToken }) {
      const scope = await trustedScope(actorContext, true);
      const result = await bind(db,"DELETE FROM ai_job_leases WHERE job_id=? AND tenant_id=? AND actor_id=? AND worker_id=? AND fencing_token=?",
        [jobId,scope.tenantId,scope.actorId,workerId,fencingToken]).run();
      return changes(result) === 1;
    },
    async reconcileExpiredLeases(actorContext, now = clock(), limit = 50) {
      const scope = await trustedScope(actorContext, true);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("invalid recovery limit");
      return (await bind(db,`SELECT j.job_id,j.status,j.version,l.generation,l.fencing_token,l.expires_at
        FROM ai_jobs j JOIN ai_job_leases l ON l.job_id=j.job_id
        WHERE j.tenant_id=? AND j.actor_id=? AND l.expires_at<=? ORDER BY l.expires_at LIMIT ?`,
        [scope.tenantId,scope.actorId,now,limit]).all()).results || [];
    },
  };
  PRODUCTION_ADAPTERS.add(adapter);
  return Object.freeze(adapter);
}

/** Explicit in-memory test adapter. It is never marked as Production-ready. */
export function createMockD1RunStorage({ state = null, clock = () => Date.now(), beforeCommit = null } = {}) {
  const shared = state || { jobs:new Map(), keys:new Map(), leases:new Map(), generations:new Map(), steps:new Map(), events:[] };
  shared.steps ||= new Map(); shared.events ||= [];
  const { jobs, keys, leases, generations } = shared;
  const adapter = {
    kind: "mock",
    interfaceVersion: 2,
    state: shared,
    async create({ record, idempotencyKey, fingerprint, actorContext }) {
      if (!isTrustedActorContext(actorContext) || !(await validateTrustedActorContext(actorContext))) throw new Error("untrusted_or_stale_actor_context");
      const tenantId = actorContext.tenantId, actorId = actorContext.id;
      if (record.actorId !== actorId || record.tenantId !== tenantId) throw new Error("actor_tenant_binding_mismatch");
      const key = tenantId + ":" + actorId + ":" + idempotencyKey;
      const old = keys.get(key);
      if (old) {
        if (old.fingerprint !== fingerprint || old.jobId !== record.jobId) throw new Error("idempotency_conflict");
        return { created: false, job: structuredClone(jobs.get(old.jobId)) };
      }
      if (jobs.has(record.jobId)) throw new Error("job_id_conflict");
      const nextJob = structuredClone({ ...record, version: 1, tenantId, pendingApproval: false });
      const nextSteps = (record.plan?.steps || []).map((step,ordinal)=>({
        jobId:record.jobId,stepId:step.id,ordinal,status:"pending",tool:step.tool,
        input:structuredClone(step.input??{}),result:null,errorCode:null,attempts:0,version:1,updatedAt:record.createdAt,
      }));
      const event = { eventId:record.jobId+":created",jobId:record.jobId,tenantId,actorId,
        eventType:"job.created",fromStatus:null,toStatus:"queued",jobVersion:1,fencingToken:0,createdAt:record.createdAt };
      if (beforeCommit) await beforeCommit({operation:"create",job:structuredClone(nextJob),steps:structuredClone(nextSteps),event:structuredClone(event)});
      jobs.set(record.jobId,nextJob); keys.set(key,{fingerprint,jobId:record.jobId});
      shared.steps.set(record.jobId,nextSteps); shared.events.push(event);
      return { created: true, job: structuredClone(nextJob) };
    },
    async get(jobId, actorContext) {
      if (!isTrustedActorContext(actorContext) || !(await validateTrustedActorContext(actorContext))) throw new Error("untrusted_or_stale_actor_context");
      const item = jobs.get(jobId);
      return item && item.actorId === actorContext.id && item.tenantId === actorContext.tenantId ? structuredClone(item) : null;
    },
    async list(actorContext,{status,limit=50}={}) {
      if (!isTrustedActorContext(actorContext) || !(await validateTrustedActorContext(actorContext))) throw new Error("untrusted_or_stale_actor_context");
      if(!Number.isInteger(limit)||limit<1||limit>100) throw new TypeError("limit must be 1..100");
      return [...jobs.values()].filter(j=>j.actorId===actorContext.id&&j.tenantId===actorContext.tenantId&&(!status||j.status===status))
        .sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).slice(0,limit).map(v=>structuredClone(v));
    },
    async transition(args) {
      const current = await adapter.get(args.jobId,args.actorContext);
      if (!current || current.version !== args.expectedVersion) throw new Error("optimistic_lock_conflict");
      const latest = jobs.get(args.jobId);
      if (!latest || latest.version !== args.expectedVersion) throw new Error("optimistic_lock_conflict");
      const next = { ...latest, status: args.status, version: latest.version+1, updatedAt: args.now ?? Date.now(), ...args.patch };
      const event={eventId:args.jobId+":v"+next.version,jobId:args.jobId,tenantId:latest.tenantId,actorId:latest.actorId,
        eventType:"job."+args.status,fromStatus:latest.status,toStatus:args.status,jobVersion:next.version,
        fencingToken:latest.fencingToken||0,createdAt:args.now??Date.now()};
      if(beforeCommit) await beforeCommit({operation:"transition",job:structuredClone(next),event:structuredClone(event)});
      jobs.set(args.jobId,structuredClone(next)); shared.events.push(event); return structuredClone(next);
    },
    async acquireLease({jobId,actorContext,workerId,now=clock(),ttlMs}) {
      const current=await adapter.get(jobId,actorContext); if(!current) throw new Error("job_not_found");
      const old=leases.get(jobId); if(old && old.expires_at>now) return null;
      const generation=(generations.get(jobId)||0)+1; generations.set(jobId,generation);
      const lease={worker_id:workerId,generation,fencing_token:generation,expires_at:now+ttlMs};
      leases.set(jobId,lease); return structuredClone(lease);
    },
    async saveFenced({jobId,actorContext,workerId,fencingToken,expectedVersion,patch={},now=Date.now()}) {
      const current=await adapter.get(jobId,actorContext), lease=leases.get(jobId);
      if(!current || current.version!==expectedVersion || !lease || lease.worker_id!==workerId ||
        lease.fencing_token!==fencingToken || lease.expires_at<=now) throw new Error("stale_fencing_token_or_version");
      const next={...current,status:patch.status,result:patch.result??null,errorCode:patch.errorCode??null,error:patch.errorMessage??null,
        attempts:patch.attempts??current.attempts,pendingApproval:patch.pendingApproval===true,completedAt:patch.completedAt??null,
        fencingToken,version:current.version+1,updatedAt:now};
      const completed=Array.isArray(patch.result?.completedSteps)?patch.result.completedSteps:[];
      const pending=patch.result?.pendingApprovalStep??null;
      const nextSteps=(shared.steps.get(jobId)||[]).map(step=>({...step,
        status:completed.includes(step.stepId)?"completed":pending===step.stepId?"paused":
          patch.status==="uncertain"&&patch.result?.currentStep===step.stepId?"uncertain":
          patch.status==="failed"&&patch.result?.currentStep===step.stepId?"failed":"pending",
        result:completed.includes(step.stepId)?structuredClone(patch.result?.results?.[step.stepId]??null):null,
        errorCode:patch.errorCode??null,version:step.version+1,updatedAt:now}));
      const event={eventId:jobId+":v"+next.version+":f"+fencingToken,jobId,tenantId:current.tenantId,actorId:current.actorId,
        eventType:"job."+patch.status,fromStatus:current.status,toStatus:patch.status,jobVersion:next.version,
        fencingToken,createdAt:now};
      if(beforeCommit) await beforeCommit({operation:"saveFenced",job:structuredClone(next),steps:structuredClone(nextSteps),event:structuredClone(event)});
      jobs.set(jobId,structuredClone(next)); shared.steps.set(jobId,nextSteps); shared.events.push(event);
      return structuredClone(next);
    },
    async renewLease({jobId,actorContext,workerId,fencingToken,now=clock(),ttlMs}) {
      await adapter.get(jobId,actorContext); const v=leases.get(jobId);
      if(!v||v.worker_id!==workerId||v.fencing_token!==fencingToken||v.expires_at<=now) throw new Error("stale_lease");
      const next={...v,expires_at:now+ttlMs}; leases.set(jobId,next); return structuredClone(next);
    },
    async getLease(jobId,actorContext) { await adapter.get(jobId,actorContext); const v=leases.get(jobId); return v?structuredClone(v):null; },
    async releaseLease({jobId,actorContext,workerId,fencingToken}) {
      await adapter.get(jobId,actorContext); const v=leases.get(jobId);
      if(!v||v.worker_id!==workerId||v.fencing_token!==fencingToken) return false;
      leases.delete(jobId); return true;
    },
    async reconcileExpiredLeases(actorContext,now=clock()) {
      if(!isTrustedActorContext(actorContext)||!(await validateTrustedActorContext(actorContext))) throw new Error("untrusted_or_stale_actor_context");
      return [...leases.entries()].filter(([id,l])=>l.expires_at<=now && jobs.get(id)?.actorId===actorContext.id && jobs.get(id)?.tenantId===actorContext.tenantId)
        .map(([jobId,l])=>({jobId,status:jobs.get(jobId)?.status,version:jobs.get(jobId)?.version,fencing_token:l.fencing_token,expires_at:l.expires_at}));
    },
  };
  MOCK_ADAPTERS.add(adapter); return Object.freeze(adapter);
}

export function isProductionReadyRunStorage(storage) {
  return !!storage && PRODUCTION_ADAPTERS.has(storage) && storage.kind === "d1";
}
export function isMockRunStorage(storage) {
  return !!storage && MOCK_ADAPTERS.has(storage);
}
export function assertProductionRunStorage(storage) {
  if (!isProductionReadyRunStorage(storage)) throw new TypeError("Production Execution requires a trusted D1 Run Storage adapter");
  return true;
}
