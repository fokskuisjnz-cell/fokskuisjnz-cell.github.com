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
const request = (overrides = {}) => ({ identityProof: "valid-session", action: "read", resource: { type: "script", id: "script-1" }, ...overrides });

test("requires trusted identity resolution and validates actor status", async () => {
  assert.throws(() => createPermissionEngine({ policies }), /resolveActor/);
  const engine = createPermissionEngine({ resolveActor: async () => null, policies });
  assert.equal((await engine.authorize(request())).decision, "deny");
  assert.equal((await engine.authorize(request())).reason, "invalid_or_inactive_actor");
});
test("uses default deny when no server policy matches", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  const result = await engine.authorize(request({ action: "write", resource: { type: "unknown", id: "x" } }));
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, "no_matching_policy");
});
test("rejects invalid actions and malformed resources", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  assert.equal((await engine.authorize(request({ action: "run" }))).reason, "invalid_action");
  assert.equal((await engine.authorize(request({ resource: { type: "script" } }))).reason, "invalid_resource");
  assert.equal((await engine.authorize(request({ resource: { type: "script", id: "x", permission: "script.read" } }))).reason, "untrusted_resource_metadata");
});
test("rejects caller-supplied permission and identity metadata", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  assert.equal((await engine.authorize(request({ permission: "script.read" }))).reason, "untrusted_request_metadata");
  assert.equal((await engine.authorize(request({ permissions: ["script.read"], actor: { id: "admin" } }))).reason, "untrusted_request_metadata");
});
test("derives permission from the trusted actor and denies missing permission", async () => {
  const engine = createPermissionEngine({ resolveActor: async () => ({ id: "limited-user", active: true, permissions: ["script.read"] }), policies });
  const result = await engine.authorize(request({ action: "write" }));
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, "permission_missing");
});
test("keeps read, write, delete and execute as distinct policy actions", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  for (const action of ["read", "write", "delete", "execute"]) {
    const resource = action === "execute" ? { type: "job", id: "job-1" } : { type: "script", id: "script-1" };
    const result = await engine.authorize(request({ action, resource }));
    assert.notEqual(result.decision, "deny");
    assert.equal(result.action, action);
  }
});
test("requires approval for high and critical risk even without an explicit flag", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  const deletion = await engine.authorize(request({ action: "delete" }));
  const execution = await engine.authorize(request({ action: "execute", resource: { type: "job", id: "job-1" } }));
  assert.equal(deletion.decision, "approval_required");
  assert.equal(execution.decision, "approval_required");
  assert.equal(deletion.riskLevel, "high");
  assert.equal(execution.riskLevel, "critical");
});
test("only a trusted approval verifier can satisfy approval requirements", async () => {
  const engine = createPermissionEngine({
    resolveActor: resolver,
    verifyApproval: async (proof, context) => proof === "signed-approval" && context.actorId === "user-42",
    policies,
  });
  const base = request({ action: "delete" });
  assert.equal((await engine.authorize({ ...base, approvalProof: "forged" })).decision, "approval_required");
  const allowed = await engine.authorize({ ...base, approvalProof: "signed-approval" });
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.approvalRequired, true);
});
test("fails closed when identity or approval resolvers throw", async () => {
  const identityFailure = createPermissionEngine({ resolveActor: async () => { throw new Error("offline"); }, policies });
  assert.equal((await identityFailure.authorize(request())).reason, "identity_resolution_failed");
  const approvalFailure = createPermissionEngine({
    resolveActor: resolver, verifyApproval: async () => { throw new Error("offline"); }, policies,
  });
  assert.equal((await approvalFailure.authorize({ ...request({ action: "delete" }), approvalProof: "anything" })).decision, "approval_required");
});
test("exposes no executor or tool invocation interface", async () => {
  const engine = createPermissionEngine({ resolveActor: resolver, policies });
  assert.deepEqual(Object.keys(engine), ["authorize"]);
  assert.equal("execute" in engine, false);
  assert.equal("runTool" in engine, false);
});
