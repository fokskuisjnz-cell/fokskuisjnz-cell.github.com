const SAFE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const clone = (v) => JSON.parse(JSON.stringify(v));
const freeze = (v) => { if (v && typeof v === "object" && !Object.isFrozen(v)) { for (const x of Object.values(v)) freeze(x); Object.freeze(v); } return v; };
const binding = (v) => ({ actorId:v.actorId, jobId:v.jobId, action:v.action, resourceType:v.resourceType, resourceId:v.resourceId, taskId:v.taskId });

/** In-memory atomic mock adapter; not a distributed/production approval store. */
export function createMockApprovalStorage() {
  const records = new Map();
  const consumed = new Set();
  return Object.freeze({
    kind:"mock",
    create(record) { if(records.has(record.approvalId)) throw new Error("approval_id_conflict"); records.set(record.approvalId,clone(record)); return clone(record); },
    get(id) { const r=records.get(id); return r?clone(r):null; },
    list() { return [...records.values()].map(clone); },
    approveOnce(id, approverId, now) {
      const r=records.get(id);
      if(!r || r.status!=="pending" || r.expiresAt<=now || consumed.has(id)) return null;
      const next={...r,status:"approved",approverId,approvedAt:now};
      records.set(id,next); return clone(next);
    },
    consumeOnce(id, expected, now) {
      const r=records.get(id);
      if(!r || r.status!=="approved" || r.expiresAt<=now || consumed.has(id)) return false;
      if(JSON.stringify(binding(r))!==JSON.stringify(binding(expected))) return false;
      consumed.add(id); records.set(id,{...r,status:"consumed",consumedAt:now}); return true;
    },
  });
}

export function createApprovalEngine({storage,resolveActor,authorizeApproval,clock=()=>Date.now(),idFactory,auditLog}={}) {
  if(!storage || !["create","get","list","approveOnce","consumeOnce"].every(k=>typeof storage[k]==="function")) throw new TypeError("Trusted approval storage adapter required");
  if(typeof resolveActor!=="function" || typeof authorizeApproval!=="function") throw new TypeError("Trusted actor and approval authorization adapters required");
  if(typeof clock!=="function") throw new TypeError("Trusted clock required");\n  if(auditLog && typeof auditLog.append!=="function") throw new TypeError("Trusted Audit Log required");
  let sequence=0;
  const makeId=idFactory || (()=> "approval-"+(++sequence));
  function validBinding(v) {
    return v && ["actorId","jobId","resourceType","resourceId","taskId"].every(k=>typeof v[k]==="string"&&SAFE.test(v[k])) &&
      ["read","write","delete","execute"].includes(v.action);
  }
  async function actor(proof) {
    let a; try { a=await resolveActor(proof); } catch { throw new Error("unauthorized"); }
    if(!a || a.active!==true || typeof a.id!=="string" || !SAFE.test(a.id)) throw new Error("unauthorized");
    return a;
  }
  async function requestApproval(input) {
    const {actorId,jobId,action,resourceType,resourceId,taskId}=input||{};
    const bound={actorId,jobId,action,resourceType,resourceId,taskId};
    if(!validBinding(bound)) throw new TypeError("Invalid approval binding");
    const ttlMs=input.ttlMs===undefined?300000:input.ttlMs;
    if(!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>86400000) throw new TypeError("Approval TTL out of range");
    const approvalId=makeId();
    if(typeof approvalId!=="string"||!SAFE.test(approvalId)) throw new TypeError("Invalid approval ID");
    const record={approvalId,...bound,status:"pending",createdAt:clock(),expiresAt:clock()+ttlMs,approverId:null,approvedAt:null};
    const stored=storage.create(record);
    return freeze({approvalId:stored.approvalId,status:stored.status,expiresAt:stored.expiresAt,binding:binding(stored)});
  }
  async function approve(approvalId, approverProof) {
    if(typeof approvalId!=="string"||!SAFE.test(approvalId)) throw new TypeError("Invalid approval ID");
    const approver=await actor(approverProof);
    const current=storage.get(approvalId);
    if(!current || current.status!=="pending" || current.expiresAt<=clock()) throw new Error("approval_not_pending_or_expired");
    let allowed=false;
    try { allowed=await authorizeApproval(Object.freeze({approverId:approver.id,approval:freeze(clone(current))}))===true; } catch { allowed=false; }
    if(!allowed) throw new Error("approval_forbidden");
    const updated=storage.approveOnce(approvalId,approver.id,clock());
    if(!updated) throw new Error("approval_race_expired_or_consumed");
    return freeze({approvalId,status:updated.status,approvedAt:updated.approvedAt,binding:binding(updated)});
  }
  async function consumeApproval(proof, expected) {
    if(!proof || typeof proof!=="object" || typeof proof.approvalId!=="string" || !SAFE.test(proof.approvalId)) return false;
    if(!validBinding(expected)) return false;
    const record=storage.get(proof.approvalId);
    if(!record || record.status!=="approved" || record.expiresAt<=clock()) return false;
    // Proof carries only an identifier; all authority and binding are server-side.
    const consumed=storage.consumeOnce(proof.approvalId,expectedBinding,clock());\n    if(consumed && auditLog) await auditLog.append({type:"approval.consumed",actorId:record.actorId,jobId:record.jobId,action:record.action,resourceType:record.resourceType,resourceId:record.resourceId,taskId:record.taskId,decision:"consumed",details:{approvalId:record.approvalId}});\n    return consumed;
  }
  function get(approvalId) {
    const r=storage.get(approvalId); if(!r) return null;
    const {approverId, ...safe}=r; return freeze(safe);
  }
  return Object.freeze({requestApproval,approve,consumeApproval,get});
}
