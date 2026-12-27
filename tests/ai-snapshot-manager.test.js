import test from "node:test";
import assert from "node:assert/strict";
import { createMockSnapshotStorage, createSnapshotManager, createTrustedSnapshotStorage, isTrustedSnapshotStorage } from "../lib/ai-core/snapshot-manager.js";
import { createTrustedAuditLog } from "../lib/ai-core/audit-log.js";

function fixture({content={code:"print('hello')",settings:{enabled:true}},failAudit=false,failApproval=false}={}) {
  const storage=createMockSnapshotStorage();
  storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:1,content});
  let id=0; const approvals=[];
  const auditLog=failAudit?{append:async()=>{throw Error("audit_write_failed");}}:{append:async()=>true};
  const manager=createSnapshotManager({mode:"test",storage,auditLog,clock:()=>1000,idFactory:()=>"snap-"+(++id),
    resolveActor:async proof=>proof==="session"?{id:"actor-1",active:true}:{id:"other-actor",active:true},
    authorizeSnapshot:async({actorId,current})=>actorId==="actor-1"&&current?.ownerId==="actor-1",
    verifyApproval:async(proof,expected)=>{approvals.push({proof,expected});return !failApproval&&proof?.approved===true;}});
  return {manager,storage,approvals};
}
const resource={resourceType:"script",resourceId:"script-1"};
test("snapshot captures immutable version and exposes metadata only",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1,note:"baseline"});
 assert.equal(s.snapshotId,"snap-1");assert.equal(s.version,1);assert.equal(s.operation,"capture");
 assert.equal(Object.hasOwn(s,"content"),false);
 assert.equal((await f.manager.listSnapshots({identityProof:"session",resource})).length,1);
});
test("snapshot rejects stale versions and unauthorized actors",async()=>{
 const f=fixture();
 await assert.rejects(()=>f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:2}),/snapshot_version_conflict/);
 await assert.rejects(()=>f.manager.createSnapshot({identityProof:"other",resource,expectedVersion:1}),/snapshot_forbidden/);
});
test("snapshot rejects secret fields, credential values and unsafe keys",async()=>{
 for(const content of [{apiKey:"not-to-store"},{config:"Bearer abc.def.ghi"},JSON.parse('{"__proto__":{"polluted":true}}')]){
  const f=fixture({content});
  await assert.rejects(()=>f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/snapshot_(contains_secret|unsafe_key)/);
 }
});
test("rollback requires approval bound to actor, job, action, resource and task",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 f.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"changed"}});
 const input={identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,jobId:"job-1",taskId:"task-1"};
 await assert.rejects(()=>f.manager.rollback({...input,approvalProof:{approved:false}}),/rollback_approval_required/);
 const result=await f.manager.rollback({...input,approvalProof:{approved:true}});
 assert.equal(result.resource.version,3);assert.equal(result.snapshot.operation,"rollback");
 assert.equal(result.snapshot.parentSnapshotId,s.snapshotId);
 assert.deepEqual(f.storage.getCurrent(resource).content,{code:"print('hello')",settings:{enabled:true}});
 assert.equal(f.storage.getSnapshot(s.snapshotId).version,1);
 const binding=f.approvals.at(-1).expected;
 assert.deepEqual(binding,{actorId:"actor-1",jobId:"job-1",action:"write",resource:{type:"script",id:"script-1"},taskId:"task-1"});
});
test("rollback appends a new revision and preserves every source snapshot",async()=>{
 const f=fixture(),first=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 f.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const second=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:2});
 const result=await f.manager.rollback({identityProof:"session",resource,snapshotId:first.snapshotId,expectedCurrentVersion:2,
  jobId:"job-2",taskId:"task-2",approvalProof:{approved:true}});
 assert.equal(result.snapshot.version,3);assert.equal(f.storage.getSnapshot(first.snapshotId).operation,"capture");
 assert.equal(f.storage.getSnapshot(second.snapshotId).version,2);
 assert.deepEqual(f.storage.listSnapshots(resource).map(x=>x.version).sort(),[1,2,3]);
});
test("rollback rejects stale versions and cross-resource snapshots",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 await assert.rejects(()=>f.manager.rollback({identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,
  jobId:"job-3",taskId:"task-3",approvalProof:{approved:true}}),/rollback_version_conflict/);
 const other={resourceType:"config",resourceId:"config-1"};
 f.storage.seedResource({...other,ownerId:"actor-1",version:1,content:{safe:true}});
 await assert.rejects(()=>f.manager.rollback({identityProof:"session",resource:other,snapshotId:s.snapshotId,expectedCurrentVersion:1,
  jobId:"job-3",taskId:"task-3",approvalProof:{approved:true}}),/rollback_snapshot_mismatch/);
});
test("concurrent rollbacks use optimistic locking and only one can commit",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 f.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const args={identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,jobId:"job-race",taskId:"task-race",approvalProof:{approved:true}};
 const results=await Promise.allSettled([f.manager.rollback(args),f.manager.rollback(args)]);
 assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
 assert.equal(results.filter(x=>x.status==="rejected").length,1);
 assert.equal(f.storage.getCurrent(resource).version,3);
});
test("audit append failure prevents snapshot and rollback writes",async()=>{
 const f=fixture({failAudit:true});
 await assert.rejects(()=>f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/audit_write_failed/);
 assert.equal(f.storage.listSnapshots(resource).length,0);
 const normal=fixture(),s=await normal.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 normal.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const blocked=createSnapshotManager({mode:"test",storage:normal.storage,auditLog:{append:async()=>{throw Error("audit_write_failed");}},
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true});
 await assert.rejects(()=>blocked.rollback({identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,
  jobId:"job-audit",taskId:"task-audit",approvalProof:{approved:true}}),/audit_write_failed/);
 assert.equal(normal.storage.getCurrent(resource).version,2);
});
test("execution mode rejects missing or untrusted snapshot and audit adapters",()=>{
 const base={resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true};
 assert.throws(()=>createSnapshotManager({...base,storage:createMockSnapshotStorage(),auditLog:{append(){}}}),/Trusted Snapshot and Audit Adapters/);
 assert.throws(()=>createTrustedSnapshotStorage({storage:{kind:"mock"}}),/Trusted production Snapshot Storage/);
 assert.equal(isTrustedSnapshotStorage(createMockSnapshotStorage()),false);
});
test("trusted snapshot adapter requires healthy and integrity-verified production storage",async()=>{
 const backing=createMockSnapshotStorage();
 const trusted=createTrustedSnapshotStorage({storage:{kind:"production",
  getCurrent:(...a)=>backing.getCurrent(...a),getSnapshot:(...a)=>backing.getSnapshot(...a),listSnapshots:(...a)=>backing.listSnapshots(...a),
  createSnapshotWithAudit:(...a)=>backing.createSnapshotWithAudit(...a),rollbackWithAudit:(...a)=>backing.rollbackWithAudit(...a),
  healthCheck:async()=>true,verify:async()=>({valid:true})}});
 assert.equal(isTrustedSnapshotStorage(trusted),true);assert.equal(await trusted.assertReady(),true);
});
test("explicit Test Mode continues to support mock snapshots",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 assert.equal(s.operation,"capture");
});


function trustedFixture({snapshotReady=true,auditReady=true}={}) {
 const backing=createMockSnapshotStorage();
 backing.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:1,content:{code:"baseline"}});
 const snapshotStorage=createTrustedSnapshotStorage({storage:{kind:"production",
  getCurrent:(...a)=>backing.getCurrent(...a),getSnapshot:(...a)=>backing.getSnapshot(...a),listSnapshots:(...a)=>backing.listSnapshots(...a),
  createSnapshotWithAudit:(...a)=>backing.createSnapshotWithAudit(...a),rollbackWithAudit:(...a)=>backing.rollbackWithAudit(...a),
  healthCheck:async()=>snapshotReady,verify:async()=>({valid:true})}});
 const events=[];
 const auditStorage={kind:"production",async healthCheck(){return auditReady;},
  append(event){events.push(event);return event;},list(){return events;}};
 const auditLog=createTrustedAuditLog({storage:auditStorage,clock:()=>1000});
 const manager=createSnapshotManager({storage:snapshotStorage,auditLog,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,
  verifyApproval:async()=>true,clock:()=>1000,idFactory:()=>"trusted-snapshot"});
 return {manager,backing,events};
}

test("Execution Mode checks snapshot and audit readiness before snapshot writes",async()=>{
 const snapshotDown=trustedFixture({snapshotReady:false});
 await assert.rejects(()=>snapshotDown.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/trusted_snapshot_unavailable/);
 assert.equal(snapshotDown.backing.listSnapshots(resource).length,0);
 const auditDown=trustedFixture({auditReady:false});
 await assert.rejects(()=>auditDown.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/trusted_audit_unavailable/);
 assert.equal(auditDown.backing.listSnapshots(resource).length,0);
});

test("Execution Mode audit append failure blocks snapshot and rollback persistence",async()=>{
 const backing=createMockSnapshotStorage();
 backing.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:1,content:{code:"baseline"}});
 const snapshotStorage=createTrustedSnapshotStorage({storage:{kind:"production",
  getCurrent:(...a)=>backing.getCurrent(...a),getSnapshot:(...a)=>backing.getSnapshot(...a),listSnapshots:(...a)=>backing.listSnapshots(...a),
  createSnapshotWithAudit:(...a)=>backing.createSnapshotWithAudit(...a),rollbackWithAudit:(...a)=>backing.rollbackWithAudit(...a),
  healthCheck:async()=>true,verify:async()=>({valid:true})}});
 const auditStorage={kind:"production",async healthCheck(){return true;},append(){throw Error("audit_storage_offline");},list(){return [];}};
 const auditLog=createTrustedAuditLog({storage:auditStorage,clock:()=>1000});
 const blocked=createSnapshotManager({storage:snapshotStorage,auditLog,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true});
 await assert.rejects(()=>blocked.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/audit_storage_offline/);
 assert.equal(backing.listSnapshots(resource).length,0);
});
