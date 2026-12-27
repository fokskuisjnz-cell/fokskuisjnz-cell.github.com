const SAFE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const clone = (v) => JSON.parse(JSON.stringify(v));
const freeze = (v) => { if (v && typeof v === "object" && !Object.isFrozen(v)) { for (const x of Object.values(v)) freeze(x); Object.freeze(v); } return v; };
const binding = (v) => ({ actorId:v.actorId, jobId:v.jobId, action:v.action, resourceType:v.resourceType, resourceId:v.resourceId, taskId:v.taskId });

/**
 * In-memory mock adapter. Each transition holds an inaccessible intermediate
 * state while its audit append is pending, then commits or restores atomically
 * within this process. A production adapter must implement the same contract
 * with a database transaction/outbox or equivalent durable atomic protocol.
 */
export function createMockApprovalStorage() {
  const records = new Map();
  return Object.freeze({
    kind:"mock",
    async createWithAudit(record, writeAudit) {
      if(records.has(record.approvalId)) throw new Error("approval_id_conflict");
      const provisional={...record,status:"creating"};
      records.set(record.approvalId,provisional);
      try {
        await writeAudit();
        const pending={...record,status:"pending"};
        records.set(record.approvalId,pending);
        return clone(pending);
      } catch(error) {
        if(records.get(record.approvalId)===provisional) records.delete(record.approvalId);
        throw error;
      }
    },
    get(id) { const r=records.get(id); return r && !["creating","approving","consuming"].includes(r.status)?clone(r):null; },
    list() { return [...records.values()].filter(r=>!["creating","approving","consuming"].includes(r.status)).map(clone); },
    async approveWithAudit(id, approverId, now, writeAudit) {
      const r=records.get(id);
      if(!r || r.status!=="pending" || r.expiresAt<=now) return null;
      const transitional={...r,status:"approving"};
      records.set(id,transitional);
      try {
        await writeAudit();
        const approved={...r,status:"approved",approverId,approvedAt:now};
        if(records.get(id)!==transitional) throw new Error("approval_transition_lost");
        records.set(id,approved);
        return clone(approved);
      } catch(error) {
        if(records.get(id)===transitional) records.set(id,r);
        throw error;
      }
    },
    async consumeWithAudit(id, expected, now, writeAudit) {
      const r=records.get(id);
      if(!r || r.status!=="approved" || r.expiresAt<=now) return false;
      if(JSON.stringify(binding(r))!==JSON.stringify(binding(expected))) return false;
      const transitional={...r,status:"consuming"};
      records.set(id,transitional);
      try {
        await writeAudit();
        if(records.get(id)!==transitional) throw new Error("approval_transition_lost");
        records.set(id,{...r,status:"consumed",consumedAt:now});
        return true;
      } catch(error) {
        if(records.get(id)===transitional) records.set(id,r);
        throw error;
      }
    },
  });
}

import { isTrustedAuditAdapter } from "./audit-log.js";

export function createApprovalEngine({storage,resolveActor,authorizeApproval,clock=()=>Date.now(),idFactory,auditLog,mode="execution"}={}) {
  if(!["execution","test"].includes(mode)) throw new TypeError("Approval mode must be execution or test");
  if(mode==="execution" && (!isTrustedAuditAdapter(auditLog) || typeof auditLog.assertReady!=="function"))
    throw new TypeError("Execution Mode requires a Trusted Audit Adapter");
  if(mode==="test" && auditLog && typeof auditLog.append!=="function")
    throw new TypeError("Test Audit Log must expose append");
  const assertAuditReady=async()=>{if(mode==="execution") await auditLog.assertReady();};
  if(!storage || !["createWithAudit","get","list","approveWithAudit","consumeWithAudit"].every(k=>typeof storage[k]==="function")) throw new TypeError("Transactional approval storage adapter required");
  if(typeof resolveActor!=="function" || typeof authorizeApproval!=="function") throw new TypeError("Trusted actor and approval authorization adapters required");
  if(typeof clock!=="function") throw new TypeError("Trusted clock required");
  if(auditLog && typeof auditLog.append!=="function") throw new TypeError("Trusted Audit Log required");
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
  const append = async event => { if(auditLog) await auditLog.append(event); };
  async function requestApproval(input) {
    await assertAuditReady();
    const {actorId,jobId,action,resourceType,resourceId,taskId}=input||{};
    const bound={actorId,jobId,action,resourceType,resourceId,taskId};
    if(!validBinding(bound)) throw new TypeError("Invalid approval binding");
    const ttlMs=input.ttlMs===undefined?300000:input.ttlMs;
    if(!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>86400000) throw new TypeError("Approval TTL out of range");
    const now=clock(), approvalId=makeId();
    if(typeof approvalId!=="string"||!SAFE.test(approvalId)) throw new TypeError("Invalid approval ID");
    const record={approvalId,...bound,status:"pending",createdAt:now,expiresAt:now+ttlMs,approverId:null,approvedAt:null};
    const stored=await storage.createWithAudit(record,()=>append({type:"approval.requested",...bound,decision:"pending",details:{approvalId,expiresAt:record.expiresAt}}));
    return freeze({approvalId:stored.approvalId,status:stored.status,expiresAt:stored.expiresAt,binding:binding(stored)});
  }
  async function approve(approvalId, approverProof) {
    await assertAuditReady();
    if(typeof approvalId!=="string"||!SAFE.test(approvalId)) throw new TypeError("Invalid approval ID");
    const approver=await actor(approverProof), current=storage.get(approvalId);
    if(!current || current.status!=="pending" || current.expiresAt<=clock()) {
      if(current) await append({type:"approval.decision",...binding(current),decision:"expired_or_not_pending",details:{approvalId}});
      throw new Error("approval_not_pending_or_expired");
    }
    let allowed=false;
    try { allowed=await authorizeApproval(Object.freeze({approverId:approver.id,approval:freeze(clone(current))}))===true; } catch { allowed=false; }
    if(!allowed) {
      await append({type:"approval.decision",...binding(current),decision:"denied",details:{approvalId}});
      throw new Error("approval_forbidden");
    }
    const updated=await storage.approveWithAudit(approvalId,approver.id,clock(),
      ()=>append({type:"approval.decision",...binding(current),decision:"approved",details:{approvalId,approverId:approver.id}}));
    if(!updated) {
      await append({type:"approval.decision",...binding(current),decision:"race_or_replay_rejected",details:{approvalId}});
      throw new Error("approval_race_expired_or_consumed");
    }
    return freeze({approvalId,status:updated.status,approvedAt:updated.approvedAt,binding:binding(updated)});
  }
  async function consumeApproval(proof, expected) {
    await assertAuditReady();
    if(!proof || typeof proof!=="object" || typeof proof.approvalId!=="string" || !SAFE.test(proof.approvalId)) return false;
    const expectedBinding=expected&&expected.resource
      ? {actorId:expected.actorId,jobId:expected.jobId,action:expected.action,resourceType:expected.resource.type,resourceId:expected.resource.id,taskId:expected.taskId}
      : expected;
    if(!validBinding(expectedBinding)) return false;
    const record=storage.get(proof.approvalId);
    if(!record || record.status!=="approved" || record.expiresAt<=clock()) {
      if(record) await append({type:"approval.consumption_denied",...binding(record),decision:"expired_replayed_or_unapproved",details:{approvalId:record.approvalId}});
      return false;
    }
    const sameBinding=JSON.stringify(binding(record))===JSON.stringify(binding(expectedBinding));
    if(!sameBinding) {
      await append({type:"approval.consumption_denied",...binding(record),decision:"binding_mismatch",details:{approvalId:record.approvalId}});
      return false;
    }
    return storage.consumeWithAudit(proof.approvalId,expectedBinding,clock(),
      ()=>append({type:"approval.consumed",...binding(record),decision:"consumed",details:{approvalId:record.approvalId}}));
  }
  function get(approvalId) {
    const r=storage.get(approvalId); if(!r) return null;
    const {approverId,...safe}=r; return freeze(safe);
  }
  return Object.freeze({requestApproval,approve,consumeApproval,get});
}
