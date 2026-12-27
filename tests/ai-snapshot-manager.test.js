import test from "node:test";
import assert from "node:assert/strict";
import {
 createMockSnapshotStorage,createSnapshotManager,createTrustedSnapshotStorage,
 createSnapshotStorageContract,isSnapshotStorageContract,isTrustedSnapshotStorage,
 createMockSnapshotAuditAdapter,isMockSnapshotAuditAdapter,
} from "../lib/ai-core/snapshot-manager.js";

const resource={resourceType:"script",resourceId:"script-1"};
function fixture({content={code:"print('hello')",settings:{enabled:true}},failAudit=false}={}) {
 const storage=createMockSnapshotStorage();
 storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:1,content});
 let id=0;
 const auditLog=createMockSnapshotAuditAdapter({clock:()=>1000,storage:failAudit?{
  kind:"mock",append(){throw Error("audit_write_failed");},list(){return [];}
 }:undefined});
 const manager=createSnapshotManager({mode:"test",storage,auditLog,clock:()=>1000,idFactory:()=>"snap-"+(++id),
  resolveActor:async proof=>proof==="session"?{id:"actor-1",active:true}:{id:"other-actor",active:true},
  authorizeSnapshot:async({actorId,current})=>actorId==="actor-1"&&current?.ownerId==="actor-1",
  verifyApproval:async proof=>proof?.approved===true});
 return {manager,storage,auditLog};
}
test("Test Mode rejects a missing Audit Adapter",()=>{
 const storage=createMockSnapshotStorage();
 assert.throws(()=>createSnapshotManager({mode:"test",storage,resolveActor:async()=>({id:"actor-1",active:true}),
  authorizeSnapshot:async()=>true,verifyApproval:async()=>true}),/explicit Mock Snapshot Audit Adapter/);
});
test("explicit Mock Audit Adapter is accepted and records snapshot and rollback before writes",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 assert.equal(isMockSnapshotAuditAdapter(f.auditLog),true);
 assert.equal(f.auditLog.list().length,1);
 f.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const result=await f.manager.rollback({identityProof:"session",resource,snapshotId:s.snapshotId,
  expectedCurrentVersion:2,jobId:"job-1",taskId:"task-1",approvalProof:{approved:true}});
 assert.equal(result.resource.version,3);
 assert.deepEqual(f.auditLog.list().map(e=>e.type),["snapshot.created","snapshot.rollback"]);
});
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
 const result=await f.manager.rollback({identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,
  jobId:"job-1",taskId:"task-1",approvalProof:{approved:true}});
 assert.equal(result.resource.version,3);assert.equal(result.snapshot.parentSnapshotId,s.snapshotId);
 assert.deepEqual(f.storage.getCurrent(resource).content,{code:"print('hello')",settings:{enabled:true}});
 assert.equal(f.storage.getSnapshot(s.snapshotId).version,1);
});
test("rollback appends a new revision and never mutates the source snapshot",async()=>{
 const f=fixture(),first=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 const original=f.storage.getSnapshot(first.snapshotId);
 f.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const second=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:2});
 const result=await f.manager.rollback({identityProof:"session",resource,snapshotId:first.snapshotId,expectedCurrentVersion:2,
  jobId:"job-2",taskId:"task-2",approvalProof:{approved:true}});
 assert.equal(result.snapshot.version,3);
 assert.deepEqual(f.storage.getSnapshot(first.snapshotId),original);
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
test("Mock Audit Readiness Failure prevents snapshot and rollback writes",async()=>{
 const storage=createMockSnapshotStorage();
 storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:1,content:{code:"baseline"}});
 const goodAudit=createMockSnapshotAuditAdapter({clock:()=>1000});
 const good=createSnapshotManager({mode:"test",storage,auditLog:goodAudit,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true});
 const source=await good.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"changed"}});
 const corruptAudit=createMockSnapshotAuditAdapter({storage:{kind:"mock",append(){},list(){return [{sequence:9,previousHash:"BROKEN",hash:"bad"}];}}});
 const blocked=createSnapshotManager({mode:"test",storage,auditLog:corruptAudit,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true});
 await assert.rejects(()=>blocked.createSnapshot({identityProof:"session",resource,expectedVersion:2}),/mock_snapshot_audit_integrity_failure/);
 await assert.rejects(()=>blocked.rollback({identityProof:"session",resource,snapshotId:source.snapshotId,expectedCurrentVersion:2,
  jobId:"job-readiness",taskId:"task-readiness",approvalProof:{approved:true}}),/mock_snapshot_audit_integrity_failure/);
 assert.equal(storage.listSnapshots(resource).length,1);
 assert.equal(storage.getCurrent(resource).version,2);
});
test("Audit Append Failure prevents both snapshot and rollback writes",async()=>{
 const f=fixture({failAudit:true});
 await assert.rejects(()=>f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1}),/audit_write_failed/);
 assert.equal(f.storage.listSnapshots(resource).length,0);
 const normal=fixture(),s=await normal.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 normal.storage.seedResource({resourceType:"script",resourceId:"script-1",ownerId:"actor-1",version:2,content:{code:"v2"}});
 const broken=createMockSnapshotAuditAdapter({storage:{kind:"mock",append(){throw Error("audit_write_failed");},list(){return [];} }});
 const blocked=createSnapshotManager({mode:"test",storage:normal.storage,auditLog:broken,
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true});
 await assert.rejects(()=>blocked.rollback({identityProof:"session",resource,snapshotId:s.snapshotId,expectedCurrentVersion:2,
  jobId:"job-audit",taskId:"task-audit",approvalProof:{approved:true}}),/audit_write_failed/);
 assert.equal(normal.storage.getCurrent(resource).version,2);
});
test("Storage contract validation is separate from Production readiness",()=>{
 const backing=createMockSnapshotStorage();
 const deceptive={kind:"production",
  getCurrent:(...a)=>backing.getCurrent(...a),getSnapshot:(...a)=>backing.getSnapshot(...a),
  listSnapshots:(...a)=>backing.listSnapshots(...a),createSnapshotWithAudit:(...a)=>backing.createSnapshotWithAudit(...a),
  rollbackWithAudit:(...a)=>backing.rollbackWithAudit(...a),healthCheck:async()=>true,verify:async()=>({valid:true})};
 const contract=createSnapshotStorageContract({storage:deceptive});
 assert.equal(isSnapshotStorageContract(contract),true);
 assert.equal(isTrustedSnapshotStorage(contract),false);
 assert.throws(()=>createTrustedSnapshotStorage({storage:deceptive}),/not_implemented/);
 assert.throws(()=>createSnapshotManager({mode:"execution",storage:contract,auditLog:{assertReady:async()=>true,append:async()=>true},
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true}),
  /Trusted Snapshot and Audit Adapters/);
});
test("Mock-backed storage cannot pass Production Readiness Gate even with production label and callbacks",()=>{
 const backing=createMockSnapshotStorage();
 const deceptive={kind:"production",durable:true,atomicAuditWrite:true,optimisticLocking:true,integrityVerification:true,
  getCurrent:(...a)=>backing.getCurrent(...a),getSnapshot:(...a)=>backing.getSnapshot(...a),
  listSnapshots:(...a)=>backing.listSnapshots(...a),createSnapshotWithAudit:(...a)=>backing.createSnapshotWithAudit(...a),
  rollbackWithAudit:(...a)=>backing.rollbackWithAudit(...a),healthCheck:async()=>true,verify:async()=>({valid:true})};
 const contract=createSnapshotStorageContract({storage:deceptive});
 assert.equal(isTrustedSnapshotStorage(contract),false);
 assert.throws(()=>createSnapshotManager({mode:"execution",storage:contract,auditLog:{assertReady:async()=>true,append:async()=>true},
  resolveActor:async()=>({id:"actor-1",active:true}),authorizeSnapshot:async()=>true,verifyApproval:async()=>true}),
  /Trusted Snapshot and Audit Adapters/);
});
test("Test Mode continues to operate with explicit Mock Storage and Mock Audit adapters",async()=>{
 const f=fixture(),s=await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 assert.equal(s.operation,"capture");
 assert.equal(isMockSnapshotAuditAdapter(f.auditLog),true);
});

test("listSnapshots awaits asynchronous Storage and authorizes against the resolved owner resource",async()=>{
 const f=fixture();
 await f.manager.createSnapshot({identityProof:"session",resource,expectedVersion:1});
 let authorizedCurrent;
 const asyncStorage={...f.storage,getCurrent:async input=>f.storage.getCurrent(input)};
 const manager=createSnapshotManager({mode:"test",storage:asyncStorage,auditLog:f.auditLog,
  resolveActor:async proof=>proof==="session"?{id:"actor-1",active:true}:{id:"other-actor",active:true},
  authorizeSnapshot:async({actorId,current})=>{
   authorizedCurrent=current;
   return actorId===current?.ownerId&&current?.ownerId==="actor-1";
  },
  verifyApproval:async()=>true});
 const listed=await manager.listSnapshots({identityProof:"session",resource});
 assert.equal(listed.length,1);
 assert.equal(authorizedCurrent.ownerId,"actor-1");
 await assert.rejects(()=>manager.listSnapshots({identityProof:"other",resource}),/snapshot_forbidden/);
});
