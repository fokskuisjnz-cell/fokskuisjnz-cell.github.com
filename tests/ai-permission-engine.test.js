import test from "node:test";
import assert from "node:assert/strict";
import { createPermissionEngine } from "../lib/ai-core/permission-engine.js";

const policies = [
  { action: "read", resourceType: "script", permission: "script.read", riskLevel: "low" },
  { action: "write", resourceType: "script", permission: "script.write", riskLevel: "medium" },
  { action: "delete", resourceType: "script", permission: "script.delete", riskLevel: "high" },
  { action: "execute", resourceType: "job", permission: "job.execute", riskLevel: "critical" },
];
const actor = { id: "user-42", active: true, permissions: ["script.read", "script.write", "script.delete", "job.execute"] };
const resolver = async (proof) => proof === "valid-session" ? actor : null;
const resourceResolver = async ({ resource }) => ({ exists: true, allowed: true, resource: { ...resource }, ownerId: "user-42" });
const request = (overrides = {}) => ({ identityProof: "valid-session", action: "read", resource: { type: "script", id: "script-1" }, ...overrides });
const makeEngine = (options = {}) => createPermissionEngine({
  mode: "test",
  resolveActor: resolver, resolveResource: resourceResolver, policies, ...options,
});
const approvalStore = () => {
  const used = new Set();
  return async (proof, context) => {
    if (!proof || proof.actorId !== context.actorId || proof.action !== context.action ||
        proof.resourceType !== context.resource.type || proof.resourceId !== context.resource.id ||
        proof.taskId !== context.taskId || !Number.isFinite(proof.expiresAt) ||
        proof.expiresAt <= Date.now() || used.has(proof.nonce)) return false;
    used.add(proof.nonce);
    return true;
  };
};
const validApproval = (overrides = {}) => ({
  actorId: "user-42", action: "delete", resourceType: "script", resourceId: "script-1",
  taskId: "task-9", expiresAt: Date.now() + 60_000, nonce: "nonce-1", ...overrides,
});

test("requires trusted identity and resource resolvers", async () => {
  assert.throws(() => createPermissionEngine({ policies }), /trusted server-side Resource Resolver/);
  assert.throws(() => createPermissionEngine({ mode: "test", policies }), /resolveActor/);
  assert.throws(() => createPermissionEngine({ mode: "test", resolveActor: resolver, policies }), /resolveResource/);
  const engine = makeEngine({ resolveActor: async () => null });
  assert.equal((await engine.authorize(request())).reason, "invalid_or_inactive_actor");
});
test("uses default deny when no server policy matches", async () => {
  const result = await makeEngine().authorize(request({ action: "write", resource: { type: "unknown", id: "x" } }));
  assert.equal(result.reason, "no_matching_policy");
});
test("rejects invalid actions and malformed resources", async () => {
  const engine = makeEngine();
  assert.equal((await engine.authorize(request({ action: "run" }))).reason, "invalid_action");
  assert.equal((await engine.authorize(request({ resource: { type: "script" } }))).reason, "invalid_resource");
  assert.equal((await engine.authorize(request({ resource: { type: "script", id: "x", permission: "script.read" } }))).reason, "untrusted_resource_metadata");
});
test("rejects caller-supplied permission and identity metadata", async () => {
  const engine = makeEngine();
  assert.equal((await engine.authorize(request({ permission: "script.read" }))).reason, "untrusted_request_metadata");
  assert.equal((await engine.authorize(request({ permissions: ["script.read"], actor: { id: "admin" } }))).reason, "untrusted_request_metadata");
});
test("derives permission from trusted actor and denies missing permission", async () => {
  const engine = makeEngine({ resolveActor: async () => ({ id: "limited-user", active: true, permissions: ["script.read"] }) });
  assert.equal((await engine.authorize(request({ action: "write" }))).reason, "permission_missing");
});
test("keeps read, write, delete and execute as distinct policy actions", async () => {
  const engine = makeEngine();
  for (const action of ["read", "write", "delete", "execute"]) {
    const resource = action === "execute" ? { type: "job", id: "job-1" } : { type: "script", id: "script-1" };
    const result = await engine.authorize(request({ action, resource, taskId: action === "execute" || action === "delete" ? "task-1" : undefined,
      approvalProof: action === "execute" ? { actorId: "user-42", action: "execute", resourceType: "job", resourceId: "job-1", taskId: "task-1", expiresAt: Date.now()+10000, nonce: "exec-1" } :
      action === "delete" ? validApproval({ nonce: "del-1" }) : undefined }));
    assert.notEqual(result.decision, "deny");
    assert.equal(result.action, action);
  }
});
test("requires a bound approval for high and critical risk", async () => {
  const engine = makeEngine({ consumeApproval: approvalStore() });
  assert.equal((await engine.authorize(request({ action: "delete" }))).decision, "approval_required");
  assert.equal((await engine.authorize(request({ action: "delete", taskId: "task-9" }))).decision, "approval_required");
});
test("consumes approvals once and prevents replay", async () => {
  const engine = makeEngine({ consumeApproval: approvalStore() });
  const req = request({ action: "delete", taskId: "task-9", approvalProof: validApproval() });
  assert.equal((await engine.authorize(req)).decision, "allow");
  assert.equal((await engine.authorize(req)).decision, "approval_required");
});
test("rejects approvals bound to another actor, action, resource or task", async () => {
  for (const change of [
    { actorId: "other-user" }, { action: "write" }, { resourceType: "account" }, { resourceId: "script-2" }, { taskId: "task-other" },
  ]) {
    const engine = makeEngine({ consumeApproval: approvalStore() });
    const result = await engine.authorize(request({ action: "delete", taskId: "task-9", approvalProof: validApproval(change) }));
    assert.equal(result.decision, "approval_required");
  }
});
test("rejects expired approvals", async () => {
  const engine = makeEngine({ consumeApproval: approvalStore() });
  const result = await engine.authorize(request({ action: "delete", taskId: "task-9", approvalProof: validApproval({ expiresAt: Date.now() - 1 }) }));
  assert.equal(result.decision, "approval_required");
});
test("denies access to another user's resource (IDOR)", async () => {
  const engine = makeEngine({ resolveResource: async ({ resource }) => ({ exists: true, allowed: false, resource, ownerId: "victim-7" }) });
  const result = await engine.authorize(request({ resource: { type: "script", id: "victim-script" } }));
  assert.equal(result.reason, "resource_forbidden");
});
test("denies nonexistent resources and forged resource identifiers", async () => {
  const missing = makeEngine({ resolveResource: async () => ({ exists: false }) });
  assert.equal((await missing.authorize(request())).reason, "resource_not_found");
  const mismatch = makeEngine({ resolveResource: async ({ resource }) => ({ exists: true, allowed: true, resource: { ...resource, id: "canonical-other-id" } }) });
  assert.equal((await mismatch.authorize(request())).reason, "resource_identity_mismatch");
});
test("fails closed when identity, resource or approval resolver fails", async () => {
  assert.equal((await makeEngine({ resolveActor: async () => { throw Error("offline"); } }).authorize(request())).reason, "identity_resolution_failed");
  assert.equal((await makeEngine({ resolveResource: async () => { throw Error("offline"); } }).authorize(request())).reason, "resource_resolution_failed");
  const engine = makeEngine({ consumeApproval: async () => { throw Error("offline"); } });
  assert.equal((await engine.authorize(request({ action: "delete", taskId: "task-9", approvalProof: validApproval() }))).decision, "approval_required");
});
test("exposes no executor or tool invocation interface", async () => {
  const engine = makeEngine();
  assert.deepEqual(Object.keys(engine), ["authorize"]);
  assert.equal("execute" in engine, false);
  assert.equal("runTool" in engine, false);
});

test("denies owner mismatch even when resource resolver says allowed", async () => {
  const engine = makeEngine({ resolveResource: async ({ resource }) => ({ exists: true, allowed: true, resource, ownerId: "someone-else" }) });
  const result = await engine.authorize(request());
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, "resource_forbidden");
});
test("allows a non-owner only with an explicitly configured actor-bound share grant", async () => {
  const engine = makeEngine({
    policies: [{ action: "read", resourceType: "script", permission: "script.read", riskLevel: "low", resourceAccess: ["owner", "shared"] }],
    resolveResource: async ({ actorId, action, resource }) => ({
      exists: true, allowed: true, ownerId: "owner-1", resource,
      access: { mode: "shared", actorId, action, resourceType: resource.type, resourceId: resource.id },
    }),
  });
  assert.equal((await engine.authorize(request())).decision, "allow");
});
test("allows scope access only when the policy explicitly lists the granted scope", async () => {
  const engine = makeEngine({
    policies: [{ action: "read", resourceType: "script", permission: "script.read", riskLevel: "low", resourceAccess: ["scope"], allowedScopes: ["team:docs"] }],
    resolveResource: async ({ actorId, action, resource }) => ({
      exists: true, allowed: true, ownerId: "owner-1", resource,
      access: { mode: "scope", actorId, action, resourceType: resource.type, resourceId: resource.id, scope: "team:docs" },
    }),
  });
  assert.equal((await engine.authorize(request())).decision, "allow");
});
test("rejects shared or scope grants bound to another actor or resource", async () => {
  const engine = makeEngine({
    policies: [{ action: "read", resourceType: "script", permission: "script.read", riskLevel: "low", resourceAccess: ["shared", "scope"], allowedScopes: ["team:docs"] }],
    resolveResource: async ({ actorId, action, resource }) => ({
      exists: true, allowed: true, ownerId: "owner-1", resource,
      access: { mode: "shared", actorId: "attacker", action, resourceType: resource.type, resourceId: resource.id },
    }),
  });
  assert.equal((await engine.authorize(request())).reason, "resource_forbidden");
});
