import test from "node:test";
import assert from "node:assert/strict";
import { onRequest } from "../functions/_middleware.js";
import { createMockIdentityProvider, createTrustedActorResolver } from "../lib/ai-core/trusted-identity.js";

const token = "middleware-session-token-0123456789";
const makeContext = ({ cookie = token, resolver } = {}) => {
  const headers = { "X-Nexus-Pin": "test-admin-pin" };
  if (cookie) headers.Cookie = "__Host-nexus_session=" + cookie;
  const request = new Request("https://nexus.invalid/api/ai-studio", { headers });
  const context = {
    request,
    env: {
      NEXUS_PIN: "test-admin-pin",
      NEXUS_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ n: 0 }), run: async () => ({ success: true }) }) }) },
    },
    data: resolver === undefined ? {} : { trustedIdentityResolver: resolver },
    next: async () => Response.json({ ok: true, actorId: context.data.trustedActor?.id || null }),
  };
  return context;
};
const makeResolver = () => {
  const provider = createMockIdentityProvider({
    sessions: [{ token, sessionId: "session-middleware", actorId: "actor-middleware", tenantId: "tenant-middleware", expiresAt: Date.now() + 60_000 }],
    actors: [{ id: "actor-middleware", tenantId: "tenant-middleware", active: true, permissions: ["studio.read"] }],
  });
  return createTrustedActorResolver({ identityProvider: provider });
};

test("Middleware attaches only the Actor resolved from the trusted session cookie", async () => {
  const context = makeContext({ resolver: makeResolver() });
  const response = await onRequest(context);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, actorId: "actor-middleware" });
});
test("Middleware denies a missing session when a trusted identity resolver is configured", async () => {
  const context = makeContext({ cookie: null, resolver: makeResolver() });
  const response = await onRequest(context);
  assert.equal(response.status, 401);
});
test("Middleware fails closed when the injected identity provider is invalid", async () => {
  const context = makeContext({ resolver: { resolve: async () => ({ id: "forged", tenantId: "tenant-middleware", active: true, permissions: ["admin"] }) } });
  const response = await onRequest(context);
  assert.equal(response.status, 401);
});
