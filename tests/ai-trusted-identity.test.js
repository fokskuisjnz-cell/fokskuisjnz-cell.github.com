import test from "node:test";
import assert from "node:assert/strict";
import {
  createMockIdentityProvider,
  createTrustedActorResolver,
  createMockResourceResolver,
  isTrustedActorContext,
  isTrustedProductionActorContext,
} from "../lib/ai-core/trusted-identity.js";
import { createPermissionEngine } from "../lib/ai-core/permission-engine.js";

const NOW = 1_900_000_000_000;
const token = "mock-session-token-0123456789abcdef";
const actors = [
  { id: "actor-a", tenantId: "tenant-a", active: true, permissions: ["script.read"] },
  { id: "actor-b", tenantId: "tenant-b", active: true, permissions: ["script.read", "script.write"] },
];
const session = (overrides = {}) => ({
  token, sessionId: "session-a", actorId: "actor-a", tenantId: "tenant-a",
  expiresAt: NOW + 60_000, active: true, ...overrides,
});
const request = (cookie = token, query = "") => new Request("https://nexus.invalid/api/resource" + query, {
  headers: cookie ? { Cookie: "__Host-nexus_session=" + cookie } : {},
});
const setup = ({ sessions = [session()], actorRecords = actors, resources = [
  { tenantId: "tenant-a", type: "script", id: "script-a", ownerId: "actor-a" },
  { tenantId: "tenant-b", type: "script", id: "script-b", ownerId: "actor-b" },
], clock = () => NOW } = {}) => {
  const identityProvider = createMockIdentityProvider({ sessions, actors: actorRecords, clock });
  const actorResolver = createTrustedActorResolver({ identityProvider, clock });
  const resourceResolver = createMockResourceResolver({ resources });
  const engine = createPermissionEngine({
    mode: "test", resolveActor: async () => null, resolveResource: resourceResolver,
    policies: [
      { action: "read", resourceType: "script", permission: "script.read", riskLevel: "low" },
      { action: "write", resourceType: "script", permission: "script.write", riskLevel: "medium" },
    ],
  });
  return { identityProvider, actorResolver, resourceResolver, engine, clock };
};
const authorize = (engine, actorContext, resource = { type: "script", id: "script-a" }, extra = {}) =>
  engine.authorize({ actorContext, action: "read", resource, ...extra });

test("valid server session resolves a branded Actor and Tenant Context", async () => {
  const { actorResolver } = setup();
  const actor = await actorResolver.resolve(request());
  assert.equal(isTrustedActorContext(actor), true);
  assert.equal(actor.id, "actor-a");
  assert.equal(actor.tenantId, "tenant-a");
  assert.equal(actor.permissions.includes("script.read"), true);
  assert.equal("token" in actor, false);
});
test("missing session cookie is denied", async () => {
  const { actorResolver } = setup();
  assert.equal(await actorResolver.resolve(request(null)), null);
});
test("expired session is denied", async () => {
  const { actorResolver } = setup({ sessions: [session({ expiresAt: NOW })] });
  assert.equal(await actorResolver.resolve(request()), null);
});
test("revoked session is denied", async () => {
  const { actorResolver, identityProvider } = setup();
  identityProvider.revokeSession("session-a");
  assert.equal(await actorResolver.resolve(request()), null);
});
test("forged Actor ID in query/body or a copied Actor Context cannot authorize", async () => {
  const { actorResolver, engine } = setup();
  const actor = await actorResolver.resolve(request(token, "?actorId=actor-b&tenantId=tenant-b"));
  assert.equal(actor.id, "actor-a");
  assert.equal((await authorize(engine, { ...actor })).reason, "untrusted_or_stale_actor_context");
  assert.equal((await engine.authorize({
    actorContext: actor, actorId: "actor-b", action: "read", resource: { type: "script", id: "script-a" },
  })).reason, "untrusted_request_metadata");
});
test("cross-tenant resource lookup is denied even when the ID exists in another tenant", async () => {
  const { actorResolver, engine } = setup();
  const actor = await actorResolver.resolve(request());
  const result = await authorize(engine, actor, { type: "script", id: "script-b" });
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, "resource_not_found");
});
test("resource owner mismatch is denied even if a resolver claims allowed", async () => {
  const { actorResolver, engine } = setup();
  const actor = await actorResolver.resolve(request());
  const hostileResolver = createMockResourceResolver({
    resources: [{ tenantId: "tenant-a", type: "script", id: "script-a", ownerId: "actor-b" }],
  });
  const guarded = createPermissionEngine({
    mode: "test", resolveActor: async () => null, resolveResource: hostileResolver,
    policies: [{ action: "read", resourceType: "script", permission: "script.read", riskLevel: "low" }],
  });
  assert.equal((await authorize(guarded, actor)).reason, "resource_forbidden");
});
test("permission escalation through request metadata is rejected", async () => {
  const { actorResolver, engine } = setup();
  const actor = await actorResolver.resolve(request());
  assert.equal((await engine.authorize({
    actorContext: actor, action: "write", resource: { type: "script", id: "script-a" },
  })).reason, "permission_missing");
  assert.equal((await engine.authorize({
    actorContext: actor, permissions: ["script.write"], action: "write",
    resource: { type: "script", id: "script-a" },
  })).reason, "untrusted_request_metadata");
});
test("session identity changes are revalidated and stale Actor Context is rejected", async () => {
  const { actorResolver, identityProvider, engine } = setup();
  const first = await actorResolver.resolve(request());
  identityProvider.updateSession("session-a", { actorId: "actor-b", tenantId: "tenant-b" });
  assert.equal((await authorize(engine, first)).reason, "untrusted_or_stale_actor_context");
  const second = await actorResolver.resolve(request());
  assert.equal(second.id, "actor-b");
  assert.equal(second.tenantId, "tenant-b");
});
test("invalid Identity Provider fails closed", async () => {
  assert.throws(() => createTrustedActorResolver({ identityProvider: { mode: "test", getSession: async () => null } }), /Mock\/Test Identity Provider/);
});

test("Mock Actor Context is never accepted as a Production Identity", async () => {
  const { actorResolver } = setup();
  const actor = await actorResolver.resolve(request());
  assert.equal(isTrustedActorContext(actor), true);
  assert.equal(isTrustedProductionActorContext(actor), false);
  assert.throws(() => createPermissionEngine({
    mode: "execution", resolveResource: createMockResourceResolver({ resources: [] }),
    policies: [{ action: "read", resourceType: "script", permission: "script.read", riskLevel: "low" }],
  }), /trusted server-side Resource Resolver/);
});
