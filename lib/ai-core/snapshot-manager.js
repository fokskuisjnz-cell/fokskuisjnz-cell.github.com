import { createAuditLog, createMockAuditStorage, isTrustedAuditAdapter } from "./audit-log.js";

const SAFE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SECRET_KEY = /password|secret|api.?key|token|credential|private.?key|access.?key|session|identity.?proof/i;
const SECRET_VALUE = [
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/i,
  /\bsk-(?:live_|test_|proj_|ant-)?[A-Za-z0-9_-]{12,}\b/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAQ\.[0-9A-Za-z_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];
const clone = value => JSON.parse(JSON.stringify(value));
const freeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
function validateContent(value, depth = 0) {
  if (depth > 12) throw new TypeError("snapshot_content_too_deep");
  if (value === null || typeof value === "boolean" || typeof value === "number") return;
  if (typeof value === "string") {
    if (SECRET_VALUE.some(pattern => pattern.test(value))) throw new TypeError("snapshot_contains_secret");
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 10000) throw new TypeError("snapshot_collection_too_large");
    for (const item of value) validateContent(item, depth + 1);
    return;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    throw new TypeError("snapshot_content_must_be_json");
  const keys = Object.keys(value);
  if (keys.length > 10000) throw new TypeError("snapshot_collection_too_large");
  for (const key of keys) {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new TypeError("snapshot_unsafe_key");
    if (SECRET_KEY.test(key)) throw new TypeError("snapshot_contains_secret_field");
    validateContent(value[key], depth + 1);
  }
}
async function digest(value) {
  if (!globalThis.crypto?.subtle) throw new Error("WebCrypto SHA-256 unavailable");
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (bytes.length > 1_048_576) throw new TypeError("snapshot_content_too_large");
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, "0")).join("");
}
const keyOf = resource => resource.resourceType + ":" + resource.resourceId;
const metadata = record => {
  const { content, ...safe } = record;
  return freeze(clone(safe));
};

function createLock() {
  const tails = new Map();
  return async (key, operation) => {
    const prior = tails.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = prior.then(() => gate);
    tails.set(key, tail);
    await prior;
    try { return await operation(); }
    finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/** Explicitly in-memory; suitable for unit tests and previews only. */
export function createMockSnapshotStorage() {
  const current = new Map(), snapshots = new Map(), lock = createLock();
  return Object.freeze({
    kind: "mock",
    seedResource({ resourceType, resourceId, ownerId, version = 1, content }) {
      if (!["script", "config"].includes(resourceType) || !SAFE.test(resourceId || "") ||
          !SAFE.test(ownerId || "") || !Number.isSafeInteger(version) || version < 1)
        throw new TypeError("invalid_mock_resource");
      current.set(resourceType + ":" + resourceId, {
        resourceType, resourceId, ownerId, version, content: clone(content),
      });
    },
    getCurrent(resource) {
      const value = current.get(keyOf(resource));
      return value ? clone(value) : null;
    },
    getSnapshot(snapshotId) {
      const value = snapshots.get(snapshotId);
      return value ? clone(value) : null;
    },
    listSnapshots(resource) {
      return [...snapshots.values()].filter(item =>
        item.resourceType === resource.resourceType && item.resourceId === resource.resourceId)
        .sort((a, b) => b.createdAt - a.createdAt).map(clone);
    },
    async createSnapshotWithAudit(record, expectedVersion, writeAudit) {
      return lock(keyOf(record), async () => {
        const live = current.get(keyOf(record));
        if (!live || live.version !== expectedVersion) throw new Error("snapshot_version_conflict");
        if (snapshots.has(record.snapshotId)) throw new Error("snapshot_id_conflict");
        await writeAudit();
        snapshots.set(record.snapshotId, clone(record));
        return clone(record);
      });
    },
    async rollbackWithAudit({ source, record, expectedCurrentVersion, writeAudit }) {
      return lock(keyOf(record), async () => {
        const live = current.get(keyOf(record));
        const storedSource = snapshots.get(source.snapshotId);
        if (!live || live.version !== expectedCurrentVersion) throw new Error("rollback_version_conflict");
        if (!storedSource || storedSource.contentHash !== source.contentHash ||
            storedSource.resourceType !== record.resourceType || storedSource.resourceId !== record.resourceId)
          throw new Error("rollback_snapshot_mismatch");
        if (snapshots.has(record.snapshotId)) throw new Error("snapshot_id_conflict");
        await writeAudit();
        snapshots.set(record.snapshotId, clone(record));
        current.set(keyOf(record), {
          resourceType: record.resourceType, resourceId: record.resourceId,
          ownerId: live.ownerId, version: record.version, content: clone(record.content),
        });
        return { snapshot: clone(record), current: clone(current.get(keyOf(record))) };
      });
    },
  });
}

// Contract validation is deliberately separate from production trust.
// A matching interface, a "production" label, or a health callback is not
// evidence that the backing store is durable or transactionally safe.
const TRUSTED_SNAPSHOT_STORES = new WeakSet();
const MOCK_SNAPSHOT_AUDIT_ADAPTERS = new WeakSet();
const STORAGE_METHODS = ["getCurrent", "getSnapshot", "listSnapshots", "createSnapshotWithAudit", "rollbackWithAudit"];

export function isTrustedSnapshotStorage(value) {
  return !!value && typeof value === "object" && TRUSTED_SNAPSHOT_STORES.has(value);
}
export function isSnapshotStorageContract(value) {
  return !!value && typeof value === "object" && value.kind === "contract" &&
    STORAGE_METHODS.every(name => typeof value[name] === "function");
}
/** Validate and wrap an adapter interface without granting Production trust. */
export function createSnapshotStorageContract({ storage } = {}) {
  if (!storage || STORAGE_METHODS.some(name => typeof storage[name] !== "function"))
    throw new TypeError("Snapshot Storage contract methods required");
  return Object.freeze({
    kind: "contract",
    getCurrent: (...args) => storage.getCurrent(...args),
    getSnapshot: (...args) => storage.getSnapshot(...args),
    listSnapshots: (...args) => storage.listSnapshots(...args),
    createSnapshotWithAudit: (...args) => storage.createSnapshotWithAudit(...args),
    rollbackWithAudit: (...args) => storage.rollbackWithAudit(...args),
  });
}
/** No durable production implementation is shipped; fail closed until one exists. */
export function createTrustedSnapshotStorage() {
  throw new Error("trusted_snapshot_production_adapter_not_implemented");
}

/** Explicit, branded Mock Audit adapter for Test Mode only. */
export function createMockSnapshotAuditAdapter({ clock = () => Date.now(), storage = createMockAuditStorage() } = {}) {
  if (!storage || storage.kind !== "mock" || typeof storage.append !== "function" || typeof storage.list !== "function")
    throw new TypeError("Mock Audit Storage contract required");
  const log = createAuditLog({ storage, clock });
  const adapter = Object.freeze({
    kind: "mock",
    append: log.append,
    verify: log.verify,
    list: log.list,
    async assertReady() {
      const result = await log.verify();
      if (result.valid !== true) throw new Error("mock_snapshot_audit_integrity_failure");
      return true;
    },
  });
  MOCK_SNAPSHOT_AUDIT_ADAPTERS.add(adapter);
  return adapter;
}
export function isMockSnapshotAuditAdapter(value) {
  return !!value && typeof value === "object" && MOCK_SNAPSHOT_AUDIT_ADAPTERS.has(value);
}

export function createSnapshotManager({
  mode = "execution", storage, auditLog, resolveActor, authorizeSnapshot,
  verifyApproval, clock = () => Date.now(), idFactory,
} = {}) {
  if (!["execution", "test"].includes(mode)) throw new TypeError("Snapshot mode must be execution or test");
  if (mode === "execution" &&
      (!isTrustedSnapshotStorage(storage) || typeof storage.assertReady !== "function" ||
       !isTrustedAuditAdapter(auditLog) || typeof auditLog.assertReady !== "function"))
    throw new TypeError("Execution Mode requires Trusted Snapshot and Audit Adapters");
  if (mode === "test" && storage?.kind !== "mock")
    throw new TypeError("Test Mode requires Mock Snapshot Storage");
  if (mode === "test" && !isMockSnapshotAuditAdapter(auditLog))
    throw new TypeError("Test Mode requires an explicit Mock Snapshot Audit Adapter");
  if (mode === "execution" && !isTrustedSnapshotStorage(storage))
    throw new TypeError("Execution Mode requires a verified durable Production Snapshot Adapter");
  if (typeof resolveActor !== "function" || typeof authorizeSnapshot !== "function")
    throw new TypeError("Trusted actor and snapshot authorization adapters are required");
  if (typeof verifyApproval !== "function") throw new TypeError("Trusted rollback approval verifier is required");
  if (typeof clock !== "function") throw new TypeError("Trusted clock required");

  let sequence = 0;
  const makeId = idFactory || (() => "snapshot-" + (++sequence));
  async function assertReady() {
    if (typeof auditLog.assertReady !== "function") throw new Error("snapshot_audit_not_ready");
    await auditLog.assertReady();
    if (mode === "execution") await storage.assertReady();
  }
  async function actor(proof) {
    let resolved;
    try { resolved = await resolveActor(proof); } catch { throw new Error("unauthorized"); }
    if (!resolved || resolved.active !== true || typeof resolved.id !== "string" || !SAFE.test(resolved.id))
      throw new Error("unauthorized");
    return resolved;
  }
  async function authorize(resolved, action, resource, current, expectedVersion) {
    let allowed = false;
    try {
      allowed = await authorizeSnapshot(Object.freeze({
        actorId: resolved.id, action, resource: freeze(clone(resource)),
        current: current ? freeze(clone({ ...current, content: undefined })) : null,
        expectedVersion,
      })) === true;
    } catch { allowed = false; }
    if (!allowed) throw new Error("snapshot_forbidden");
  }
  async function append(type, record, details) {
    await auditLog.append({
      type, actorId: record.actorId, action: type,
      resourceType: record.resourceType, resourceId: record.resourceId,
      details,
    });
  }
  function validateResource(resource) {
    if (!resource || !["script", "config"].includes(resource.resourceType) ||
        !SAFE.test(resource.resourceId || "")) throw new TypeError("invalid_snapshot_resource");
    return Object.freeze({ resourceType: resource.resourceType, resourceId: resource.resourceId });
  }
  async function createSnapshot({ identityProof, resource: input, expectedVersion, note = "" } = {}) {
    await assertReady();
    const resource = validateResource(input);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TypeError("expectedVersion required");
    if (typeof note !== "string" || note.length > 200) throw new TypeError("snapshot note too long");
    const resolved = await actor(identityProof);
    const current = await storage.getCurrent(resource);
    if (!current) throw new Error("snapshot_resource_not_found");
    await authorize(resolved, "snapshot.create", resource, current, expectedVersion);
    if (current.version !== expectedVersion) throw new Error("snapshot_version_conflict");
    validateContent(current.content);
    const contentHash = await digest(current.content);
    const snapshotId = makeId();
    if (typeof snapshotId !== "string" || !SAFE.test(snapshotId)) throw new TypeError("invalid_snapshot_id");
    const record = {
      snapshotId, actorId: resolved.id, ownerId: current.ownerId,
      resourceType: resource.resourceType, resourceId: resource.resourceId,
      version: current.version, parentSnapshotId: null, operation: "capture",
      content: clone(current.content), contentHash, note, createdAt: clock(),
    };
    const stored = await storage.createSnapshotWithAudit(record, expectedVersion,
      () => append("snapshot.created", record, { snapshotId, version: record.version, contentHash }));
    return metadata(stored);
  }
  async function listSnapshots({ identityProof, resource: input } = {}) {
    await assertReady();
    const resource = validateResource(input), resolved = await actor(identityProof);
    const current = await storage.getCurrent(resource);
    if (!current) throw new Error("snapshot_resource_not_found");
    await authorize(resolved, "snapshot.list", resource, current, current.version);
    return freeze((await storage.listSnapshots(resource)).map(metadata));
  }
  async function rollback({ identityProof, resource: input, snapshotId, expectedCurrentVersion, jobId, taskId, approvalProof } = {}) {
    await assertReady();
    const resource = validateResource(input);
    if (!SAFE.test(snapshotId || "") || !Number.isSafeInteger(expectedCurrentVersion) || expectedCurrentVersion < 1 ||
        !SAFE.test(jobId || "") || !SAFE.test(taskId || "") || !approvalProof)
      throw new TypeError("rollback requires snapshot, version, job, task and approval proof");
    const resolved = await actor(identityProof);
    const current = await storage.getCurrent(resource), source = await storage.getSnapshot(snapshotId);
    if (!current || !source) throw new Error("rollback_snapshot_not_found");
    await authorize(resolved, "snapshot.rollback", resource, current, expectedCurrentVersion);
    if (current.version !== expectedCurrentVersion) throw new Error("rollback_version_conflict");
    if (source.resourceType !== resource.resourceType || source.resourceId !== resource.resourceId ||
        source.ownerId !== current.ownerId) throw new Error("rollback_snapshot_mismatch");
    validateContent(source.content);
    if (await digest(source.content) !== source.contentHash) throw new Error("rollback_snapshot_integrity_failure");
    let approved = false;
    try {
      approved = await verifyApproval(approvalProof, Object.freeze({
        actorId: resolved.id, jobId, action: "write",
        resource: Object.freeze({ type: resource.resourceType, id: resource.resourceId }), taskId,
      })) === true;
    } catch { approved = false; }
    if (!approved) throw new Error("rollback_approval_required");
    const snapshotIdNew = makeId();
    if (typeof snapshotIdNew !== "string" || !SAFE.test(snapshotIdNew)) throw new TypeError("invalid_snapshot_id");
    const record = {
      snapshotId: snapshotIdNew, actorId: resolved.id, ownerId: current.ownerId,
      resourceType: resource.resourceType, resourceId: resource.resourceId,
      version: current.version + 1, parentSnapshotId: source.snapshotId, operation: "rollback",
      content: clone(source.content), contentHash: source.contentHash,
      note: "rollback from " + source.snapshotId, createdAt: clock(),
    };
    const result = await storage.rollbackWithAudit({ source, record, expectedCurrentVersion,
      writeAudit: () => append("snapshot.rollback", record, {
        sourceSnapshotId: source.snapshotId, newSnapshotId: record.snapshotId,
        previousVersion: current.version, newVersion: record.version, contentHash: record.contentHash,
      }),
    });
    return Object.freeze({ snapshot: metadata(result.snapshot), resource: Object.freeze({
      resourceType: resource.resourceType, resourceId: resource.resourceId, version: result.current.version,
    }) });
  }
  return Object.freeze({ createSnapshot, listSnapshots, rollback });
}
