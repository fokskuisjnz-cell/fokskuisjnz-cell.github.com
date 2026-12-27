const MOCK_PROVIDERS = new WeakSet();
const TRUSTED_ACTORS = new WeakMap();
const TRUSTED_RESOURCE_RESOLVERS = new WeakSet();
const MOCK_RESOURCE_RESOLVERS = new WeakSet();
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const clone = (value) => value == null ? value : JSON.parse(JSON.stringify(value));
const freeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
const actorKey = (tenantId, actorId) => tenantId + ":" + actorId;

function readSessionCookie(request) {
  if (!request || !request.headers || typeof request.headers.get !== "function") return null;
  const header = request.headers.get("Cookie") || "";
  const values = header.split(";").map((part) => part.trim()).filter((part) => part.startsWith("__Host-nexus_session="));
  if (values.length !== 1) return null;
  const token = values[0].slice("__Host-nexus_session=".length);
  return token.length >= 24 && token.length <= 512 && /^[A-Za-z0-9._~-]+$/.test(token) ? token : null;
}

/** Explicitly test-only in-memory identity provider. Never wire this into a deployed Worker. */
export function createMockIdentityProvider({ sessions = [], actors = [], clock = () => Date.now() } = {}) {
  if (!Array.isArray(sessions) || !Array.isArray(actors) || typeof clock !== "function") {
    throw new TypeError("Invalid Mock Identity Provider configuration");
  }
  const sessionByToken = new Map();
  const sessionById = new Map();
  const actorDirectory = new Map();
  for (const actor of actors) {
    if (!actor || !SAFE_ID.test(actor.id || "") || !SAFE_ID.test(actor.tenantId || "") ||
        actor.active !== true || !Array.isArray(actor.permissions) ||
        actor.permissions.some((permission) => typeof permission !== "string")) {
      throw new TypeError("Invalid mock actor record");
    }
    actorDirectory.set(actorKey(actor.tenantId, actor.id), clone(actor));
  }
  for (const session of sessions) {
    if (!session || typeof session.token !== "string" || session.token.length < 24 ||
        !SAFE_ID.test(session.sessionId || "") || !SAFE_ID.test(session.actorId || "") ||
        !SAFE_ID.test(session.tenantId || "") || !Number.isFinite(session.expiresAt)) {
      throw new TypeError("Invalid mock session record");
    }
    if (sessionByToken.has(session.token) || sessionById.has(session.sessionId)) {
      throw new TypeError("Duplicate mock session");
    }
    const record = { ...clone(session), version: Number.isSafeInteger(session.version) ? session.version : 1,
      revokedAt: session.revokedAt ?? null, active: session.active !== false };
    sessionByToken.set(record.token, record);
    sessionById.set(record.sessionId, record);
  }
  const provider = {
    mode: "test",
    getSession(token) { const item = sessionByToken.get(token); return item ? clone(item) : null; },
    getSessionById(sessionId) { const item = sessionById.get(sessionId); return item ? clone(item) : null; },
    getActor(actorId, tenantId) { const item = actorDirectory.get(actorKey(tenantId, actorId)); return item ? clone(item) : null; },
    revokeSession(sessionId) {
      const item = sessionById.get(sessionId);
      if (!item) return false;
      item.revokedAt = clock();
      item.version += 1;
      return true;
    },
    updateSession(sessionId, changes = {}) {
      const item = sessionById.get(sessionId);
      if (!item || !changes || typeof changes !== "object") return false;
      if (Object.hasOwn(changes, "token")) throw new TypeError("Session token cannot be changed");
      Object.assign(item, clone(changes));
      item.version += 1;
      return true;
    },
    updateActor(actorId, tenantId, changes = {}) {
      const key = actorKey(tenantId, actorId);
      const item = actorDirectory.get(key);
      if (!item || !changes || typeof changes !== "object") return false;
      if (changes.id !== undefined || changes.tenantId !== undefined) throw new TypeError("Actor identity cannot be reassigned");
      Object.assign(item, clone(changes));
      return true;
    },
  };
  MOCK_PROVIDERS.add(provider);
  return Object.freeze(provider);
}

export function isMockIdentityProvider(provider) {
  return !!provider && MOCK_PROVIDERS.has(provider);
}

/** Resolves a fresh, opaque Actor Context from a server-validated session cookie on every request. */
export function createTrustedActorResolver({ identityProvider, clock = () => Date.now() } = {}) {
  if (!isMockIdentityProvider(identityProvider) || typeof clock !== "function") {
    throw new TypeError("A valid Mock/Test Identity Provider is required");
  }
  async function resolve(request) {
    const token = readSessionCookie(request);
    if (!token) return null;
    let session;
    try { session = await identityProvider.getSession(token); } catch { return null; }
    const now = clock();
    if (!Number.isFinite(now)) return null;
    if (!session || session.active !== true || session.revokedAt != null ||
        !Number.isFinite(session.expiresAt) || session.expiresAt <= now ||
        !SAFE_ID.test(session.sessionId || "") || !SAFE_ID.test(session.actorId || "") ||
        !SAFE_ID.test(session.tenantId || "") || !Number.isSafeInteger(session.version)) return null;
    let actor;
    try { actor = await identityProvider.getActor(session.actorId, session.tenantId); } catch { return null; }
    if (!actor || actor.active !== true || actor.id !== session.actorId ||
        actor.tenantId !== session.tenantId || !Array.isArray(actor.permissions) ||
        actor.permissions.some((permission) => typeof permission !== "string")) return null;
    const context = freeze({
      id: actor.id,
      tenantId: actor.tenantId,
      active: true,
      permissions: [...actor.permissions],
      roles: Array.isArray(actor.roles) ? [...actor.roles] : [],
      scopes: Array.isArray(actor.scopes) ? [...actor.scopes] : [],
      sessionId: session.sessionId,
      sessionVersion: session.version,
      sessionExpiresAt: session.expiresAt,
    });
    TRUSTED_ACTORS.set(context, {
      identityProvider,
      mode: "test",
      sessionId: session.sessionId,
      sessionVersion: session.version,
      actorId: actor.id,
      tenantId: actor.tenantId,
      permissions: JSON.stringify(actor.permissions),
      expiresAt: session.expiresAt,
      clock,
    });
    return context;
  }
  return Object.freeze({ resolve });
}

export function isTrustedActorContext(context) {
  return !!context && TRUSTED_ACTORS.has(context);
}

export function isTrustedProductionActorContext(context) {
  const binding = context && TRUSTED_ACTORS.get(context);
  return !!binding && binding.mode === "production";
}

/** Re-checks revocation, expiry, actor status, tenant and permission version at every authorization. */
export async function validateTrustedActorContext(context) {
  const binding = context && TRUSTED_ACTORS.get(context);
  if (!binding) return false;
  const now = binding.clock();
  if (!Number.isFinite(now) || binding.expiresAt <= now) return false;
  try {
    const session = await binding.identityProvider.getSessionById(binding.sessionId);
    if (!session || session.active !== true || session.revokedAt != null ||
        session.version !== binding.sessionVersion || session.actorId !== binding.actorId ||
        session.tenantId !== binding.tenantId || session.expiresAt !== binding.expiresAt ||
        session.expiresAt <= now) return false;
    const actor = await binding.identityProvider.getActor(binding.actorId, binding.tenantId);
    return !!actor && actor.active === true && actor.id === binding.actorId &&
      actor.tenantId === binding.tenantId &&
      JSON.stringify(actor.permissions) === binding.permissions;
  } catch {
    return false;
  }
}

/** Test-only resource directory. Tenant is part of the lookup key, not caller-controlled metadata. */
export function createMockResourceResolver({ resources = [] } = {}) {
  if (!Array.isArray(resources)) throw new TypeError("Mock resources must be an array");
  const records = new Map();
  for (const item of resources) {
    if (!item || !SAFE_ID.test(item.tenantId || "") || !SAFE_ID.test(item.type || "") ||
        !SAFE_ID.test(item.id || "") || !SAFE_ID.test(item.ownerId || "")) {
      throw new TypeError("Invalid mock resource record");
    }
    const key = item.tenantId + ":" + item.type + ":" + item.id;
    if (records.has(key)) throw new TypeError("Duplicate mock resource");
    records.set(key, clone(item));
  }
  const resolver = async ({ actorId, tenantId, action, resource }) => {
    if (!SAFE_ID.test(actorId || "") || !SAFE_ID.test(tenantId || "") ||
        !["read", "write", "delete", "execute"].includes(action) ||
        !resource || !SAFE_ID.test(resource.type || "") || !SAFE_ID.test(resource.id || "")) {
      return { exists: false };
    }
    const item = records.get(tenantId + ":" + resource.type + ":" + resource.id);
    if (!item) return { exists: false };
    return {
      exists: true,
      allowed: true,
      resource: { type: item.type, id: item.id },
      tenantId: item.tenantId,
      ownerId: item.ownerId,
      ...(item.access ? { access: clone(item.access) } : {}),
    };
  };
  MOCK_RESOURCE_RESOLVERS.add(resolver);
  return resolver;
}

export function isTrustedResourceResolver(resolver) {
  return typeof resolver === "function" && TRUSTED_RESOURCE_RESOLVERS.has(resolver);
}


export function isMockResourceResolver(resolver) {
  return typeof resolver === "function" && MOCK_RESOURCE_RESOLVERS.has(resolver);
}
