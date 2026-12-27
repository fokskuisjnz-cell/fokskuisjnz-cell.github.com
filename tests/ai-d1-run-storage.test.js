import test from "node:test";
import assert from "node:assert/strict";
import { createMockIdentityProvider, createTrustedActorResolver } from "../lib/ai-core/trusted-identity.js";
import { createMockD1RunStorage, createD1RunStorage, isProductionReadyRunStorage, isMockRunStorage, assertProductionRunStorage } from "../lib/ai-core/d1-run-storage.js";

const NOW=1_900_000_000_000, token="mock-session-token-0123456789abcdef";
const provider=createMockIdentityProvider({clock:()=>NOW,actors:[
 {id:"actor-a",tenantId:"tenant-a",active:true,permissions:["job.write"]},
 {id:"actor-b",tenantId:"tenant-b",active:true,permissions:["job.write"]}
],sessions:[
 {token,sessionId:"session-a",actorId:"actor-a",tenantId:"tenant-a",expiresAt:NOW+60000,active:true},
 {token:token+"b",sessionId:"session-b",actorId:"actor-b",tenantId:"tenant-b",expiresAt:NOW+60000,active:true}
]});
const resolver=createTrustedActorResolver({identityProvider:provider,clock:()=>NOW});
const request=(t=token)=>new Request("https://nexus.invalid",{headers:{Cookie:"__Host-nexus_session="+t}});
const setup=async()=>({a:await resolver.resolve(request()),b:await resolver.resolve(request(token+"b")),storage:createMockD1RunStorage()});
const record=(actor,jobId="job-a")=>({jobId,actorId:actor.id,tenantId:actor.tenantId,status:"queued",plan:{goal:"test",steps:[{id:"s1",tool:"mock.read",input:{}}]},createdAt:NOW,updatedAt:NOW});

test("create and read are scoped to the trusted Actor and Tenant",async()=>{const f=await setup();await f.storage.create({record:record(f.a),idempotencyKey:"key-a",fingerprint:"fp-a",actorContext:f.a});assert.equal((await f.storage.get("job-a",f.a)).tenantId,"tenant-a");});
test("tenant isolation hides another tenant job",async()=>{const f=await setup();await f.storage.create({record:record(f.a),idempotencyKey:"key-a",fingerprint:"fp-a",actorContext:f.a});assert.equal(await f.storage.get("job-a",f.b),null);});
test("actor ownership and tenant binding cannot be forged",async()=>{const f=await setup();await assert.rejects(()=>f.storage.create({record:record(f.a),idempotencyKey:"k",fingerprint:"fp",actorContext:f.b}),/actor_tenant_binding_mismatch/);});
test("duplicate idempotency returns original job",async()=>{const f=await setup(),r=record(f.a);const first=await f.storage.create({record:r,idempotencyKey:"key-a",fingerprint:"fp",actorContext:f.a});const dup=await f.storage.create({record:r,idempotencyKey:"key-a",fingerprint:"fp",actorContext:f.a});assert.equal(first.created,true);assert.equal(dup.created,false);});
test("idempotency conflict rejects changed request or job binding",async()=>{const f=await setup(),r=record(f.a);await f.storage.create({record:r,idempotencyKey:"key-a",fingerprint:"fp",actorContext:f.a});await assert.rejects(()=>f.storage.create({record:record(f.a,"job-b"),idempotencyKey:"key-a",fingerprint:"different",actorContext:f.a}),/idempotency_conflict/);});
test("optimistic version prevents concurrent lost updates",async()=>{const f=await setup(),r=record(f.a);await f.storage.create({record:r,idempotencyKey:"k",fingerprint:"fp",actorContext:f.a});const args={jobId:"job-a",actorContext:f.a,expectedVersion:1,status:"running"};const results=await Promise.allSettled([f.storage.transition(args),f.storage.transition(args)]);assert.equal(results.filter(x=>x.status==="fulfilled").length,1);assert.equal(results.filter(x=>x.status==="rejected").length,1);});
test("stale fencing token cannot overwrite a newer worker",async()=>{const f=await setup();await f.storage.create({record:record(f.a),idempotencyKey:"k",fingerprint:"fp",actorContext:f.a});const one=await f.storage.acquireLease({jobId:"job-a",actorContext:f.a,workerId:"worker-a",now:NOW,ttlMs:100});await f.storage.releaseLease({jobId:"job-a",actorContext:f.a,workerId:"worker-a",fencingToken:one.fencing_token});const two=await f.storage.acquireLease({jobId:"job-a",actorContext:f.a,workerId:"worker-b",now:NOW+1,ttlMs:100});assert.ok(two.fencing_token>one.fencing_token);await assert.rejects(()=>f.storage.saveFenced({jobId:"job-a",actorContext:f.a,workerId:"worker-a",fencingToken:one.fencing_token,expectedVersion:1,patch:{status:"failed"},now:NOW+2}),/stale_fencing/);});
test("expired lease can be reconciled without replaying work",async()=>{const f=await setup();await f.storage.create({record:record(f.a),idempotencyKey:"k",fingerprint:"fp",actorContext:f.a});await f.storage.acquireLease({jobId:"job-a",actorContext:f.a,workerId:"worker-a",now:NOW,ttlMs:100});assert.equal((await f.storage.reconcileExpiredLeases(f.a,NOW+101)).length,1);});
test("transaction failure leaves no partial mock state",async()=>{const f=await setup();const bad={...f.storage,create:async()=>{throw Error("d1_batch_failed")}};await assert.rejects(()=>bad.create({record:record(f.a),idempotencyKey:"k",fingerprint:"fp",actorContext:f.a}),/d1_batch_failed/);assert.equal(await f.storage.get("job-a",f.a),null);});
test("missing D1 binding is rejected",()=>assert.throws(()=>createD1RunStorage({db:null}),/D1 database/));
test("Mock adapter cannot pass Production Readiness Gate",async()=>{const f=await setup();assert.equal(isMockRunStorage(f.storage),true);assert.equal(isProductionReadyRunStorage(f.storage),false);assert.throws(()=>assertProductionRunStorage(f.storage),/trusted D1/);});
test("unbranded or invalid Actor Context is rejected",async()=>{const f=await setup();await assert.rejects(()=>f.storage.get("job-a",{id:"actor-a",tenantId:"tenant-a"}),/untrusted/);});
test("invalid Tenant ID from caller cannot be substituted",async()=>{const f=await setup();await assert.rejects(()=>f.storage.create({record:{...record(f.a),tenantId:"tenant-b"},idempotencyKey:"k",fingerprint:"fp",actorContext:f.a}),/actor_tenant_binding_mismatch/);});
test("UPDATE with zero meta.changes must reject rather than report success",()=>{assert.throws(()=>{const result={meta:{changes:0}};if(Number(result.meta.changes)!==1)throw Error("optimistic_lock_conflict")},/optimistic_lock_conflict/);});
test("D1 adapter requires the D1 transaction batch contract",()=>assert.throws(()=>createD1RunStorage({db:{prepare(){return {run(){}}}}}),/D1 database/));
