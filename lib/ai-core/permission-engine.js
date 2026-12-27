import {
  isTrustedActorContext,
  isTrustedProductionActorContext,
  isTrustedResourceResolver,
  validateTrustedActorContext,
} from "./trusted-identity.js";

const ACTIONS = new Set(["read", "write", "delete", "execute"]);
const RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);
const SAFE_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const REQUEST_KEYS = new Set(["actorContext", "identityProof", "action", "resource", "approvalProof", "taskId", "jobId"]);
const RESOURCE_KEYS = new Set(["type", "id"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function deny(reason, details = {}) {
  return Object.freeze({ decision: "deny", reason, ...details });
}
function policyKey(action, resourceType) {
  return `${action}:${resourceType}`;
}
function normalizePolicies(policies) {
  if (!Array.isArray(policies)) throw new TypeError("Policies must be an array");
  const normalized = new Map();
  for (const policy of policies) {
    if (!isPlainObject(policy)) throw new TypeError("Policy must be a plain object");
    const { action, resourceType, permission, riskLevel, approvalRequired = false, resourceAccess = ["owner"], allowedScopes = [] } = policy;
    if (!ACTIONS.has(action)) throw new TypeError("Policy action is invalid");
    if (typeof resourceType !== "string" || !SAFE_TOKEN.test(resourceType)) throw new TypeError("Policy resource type is invalid");
    if (typeof permission !== "string" || !/^[a-z][a-z0-9._:-]{0,63}$/.test(permission)) throw new TypeError("Policy permission is invalid");
    if (!RISK_LEVELS.has(riskLevel)) throw new TypeError("Policy risk level is invalid");
    if (typeof approvalRequired !== "boolean") throw new TypeError("Policy approvalRequired must be boolean");
    if (!Array.isArray(resourceAccess) || resourceAccess.length === 0 || resourceAccess.some((mode) => !["owner", "shared", "scope"].includes(mode)) || new Set(resourceAccess).size !== resourceAccess.length) throw new TypeError("Policy resourceAccess must explicitly list owner, shared, or scope");
    if (!Array.isArray(allowedScopes) || allowedScopes.some((scope) => typeof scope !== "string" || !SAFE_TOKEN.test(scope)) || new Set(allowedScopes).size !== allowedScopes.length) throw new TypeError("Policy allowedScopes must contain unique safe scope names");
    if (resourceAccess.includes("scope") && allowedScopes.length === 0) throw new TypeError("Scope access requires explicit allowedScopes");
    const key = policyKey(action, resourceType);
    if (normalized.has(key)) throw new TypeError(`Duplicate permission policy: ${key}`);
    normalized.set(key, Object.freeze({ action, resourceType, permission, riskLevel, approvalRequired, resourceAccess: Object.freeze([...resourceAccess]), allowedScopes: Object.freeze([...allowedScopes]) }));
  }
  return normalized;
}

/**
 * Server-side authorization decision point.
 * Execution mode accepts only a branded, freshly revalidated Actor Context.
 * Legacy identityProof resolution is available only in explicit Test Mode.
 */
export function createPermissionEngine({
  resolveActor, resolveResource, consumeApproval, policies = [], auditLog, mode = "execution",
} = {}) {
  if (!["execution", "test"].includes(mode)) throw new TypeError("Permission Engine mode must be execution or test");
  if (mode === "execution" && !isTrustedResourceResolver(resolveResource)) {
    throw new TypeError("Execution Mode requires a trusted server-side Resource Resolver");
  }
  if (mode === "test" && typeof resolveActor !== "function") {
    throw new TypeError("Test Mode requires a test resolveActor function");
  }
  if (mode === "test" && typeof resolveResource !== "function") {
    throw new TypeError("Test Mode requires a test resolveResource function");
  }
  if (consumeApproval !== undefined && typeof consumeApproval !== "function") throw new TypeError("consumeApproval must be a trusted function");
  if (auditLog !== undefined && typeof auditLog.append !== "function") throw new TypeError("auditLog must be a trusted audit adapter");
  const policyMap = normalizePolicies(policies);

  async function authorizeCore(request) {
    if (!isPlainObject(request)) return deny("invalid_request");
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.has(key)) return deny("untrusted_request_metadata");
    }
    if (mode === "execution" && Object.hasOwn(request, "identityProof")) return deny("untrusted_request_metadata");
    if (mode === "test" && request.actorContext === undefined && (typeof request.identityProof !== "string" || request.identityProof.length < 1 || request.identityProof.length > 4096)) return deny("invalid_identity_proof");
    if (!ACTIONS.has(request.action)) return deny("invalid_action");
    if (!isPlainObject(request.resource)) return deny("invalid_resource");
    for (const key of Object.keys(request.resource)) {
      if (!RESOURCE_KEYS.has(key)) return deny("untrusted_resource_metadata");
    }
    const { type, id } = request.resource;
    if (typeof type !== "string" || !SAFE_TOKEN.test(type) || typeof id !== "string" || !SAFE_TOKEN.test(id)) return deny("invalid_resource");
    if (request.taskId !== undefined && (typeof request.taskId !== "string" || !SAFE_TOKEN.test(request.taskId))) return deny("invalid_task_id");
    if (request.jobId !== undefined && (typeof request.jobId !== "string" || !SAFE_TOKEN.test(request.jobId))) return deny("invalid_job_id");

    const policy = policyMap.get(policyKey(request.action, type));
    if (!policy) return deny("no_matching_policy", { action: request.action, resourceType: type });

    let actor;
    if (request.actorContext !== undefined) {
      const trusted = mode === "execution"
        ? isTrustedProductionActorContext(request.actorContext)
        : isTrustedActorContext(request.actorContext);
      if (!trusted || !(await validateTrustedActorContext(request.actorContext))) {
        return deny("untrusted_or_stale_actor_context");
      }
      actor = request.actorContext;
    } else if (mode === "execution") {
      return deny("untrusted_or_stale_actor_context");
    } else {
      try { actor = await resolveActor(request.identityProof); }
      catch { return deny("identity_resolution_failed"); }
    }
    if (!isPlainObject(actor) || typeof actor.id !== "string" || !SAFE_TOKEN.test(actor.id) ||
        actor.active !== true || !Array.isArray(actor.permissions) ||
        actor.permissions.some((permission) => typeof permission !== "string")) {
      return deny("invalid_or_inactive_actor");
    }
    const tenantId = actor.tenantId || (mode === "test" ? "__test__" : "");
    if (mode === "execution" && !SAFE_TOKEN.test(tenantId)) return deny("invalid_actor_tenant");
    if (!actor.permissions.includes(policy.permission)) {
      return deny("permission_missing", { actorId: actor.id, tenantId, action: request.action, resourceType: type });
    }

    let resolved;
    try {
      resolved = await resolveResource(Object.freeze({
        actorId: actor.id, tenantId, action: policy.action,
        resource: Object.freeze({ type, id }),
      }));
    } catch { return deny("resource_resolution_failed"); }
    if (!isPlainObject(resolved) || resolved.exists !== true) return deny("resource_not_found");
    if (resolved.allowed !== true) return deny("resource_forbidden");
    if (!isPlainObject(resolved.resource) || resolved.resource.type !== type || resolved.resource.id !== id) {
      return deny("resource_identity_mismatch");
    }
    const strictTenant = mode === "execution" || request.actorContext !== undefined;
    if (strictTenant && resolved.tenantId !== tenantId) return deny("tenant_mismatch");
    if (resolved.tenantId !== undefined && resolved.tenantId !== tenantId) return deny("tenant_mismatch");

    const isOwner = typeof resolved.ownerId === "string" && resolved.ownerId === actor.id;
    let alternateAccess = false;
    if (!isOwner && isPlainObject(resolved.access)) {
      const grant = resolved.access;
      const tenantBound = strictTenant ? grant.tenantId === tenantId : (grant.tenantId === undefined || grant.tenantId === tenantId);
      const bound = grant.actorId === actor.id && tenantBound &&
        grant.action === policy.action && grant.resourceType === type && grant.resourceId === id;
      if (bound && grant.mode === "shared" && policy.resourceAccess.includes("shared")) {
        alternateAccess = true;
      } else if (bound && grant.mode === "scope" && policy.resourceAccess.includes("scope") &&
        typeof grant.scope === "string" && policy.allowedScopes.includes(grant.scope)) {
        alternateAccess = true;
      }
    }
    if (!isOwner && !alternateAccess) return deny("resource_forbidden");

    const approvalRequired = policy.approvalRequired || policy.riskLevel === "high" || policy.riskLevel === "critical";
    const context = Object.freeze({
      actorId: actor.id, tenantId, action: policy.action,
      resource: Object.freeze({ type, id }), permission: policy.permission,
      riskLevel: policy.riskLevel, approvalRequired,
      taskId: request.taskId ?? null, jobId: request.jobId ?? null,
    });
    if (approvalRequired) {
      if (request.taskId === undefined || request.approvalProof === undefined || typeof consumeApproval !== "function") {
        return Object.freeze({ decision: "approval_required", reason: "approval_required", ...context });
      }
      let consumed = false;
      try { consumed = await consumeApproval(request.approvalProof, context) === true; }
      catch { consumed = false; }
      if (!consumed) return Object.freeze({ decision: "approval_required", reason: "approval_invalid_expired_mismatched_or_replayed", ...context });
    }
    return Object.freeze({ decision: "allow", reason: "authorized", ...context });
  }
  async function authorize(request) {
    const decision = await authorizeCore(request);
    if (auditLog) await auditLog.append({
      type: "permission.decision", actorId: decision.actorId, tenantId: decision.tenantId,
      jobId: decision.jobId, action: decision.action || request?.action,
      resourceType: decision.resource?.type || request?.resource?.type,
      resourceId: decision.resource?.id || request?.resource?.id,
      taskId: decision.taskId || request?.taskId, decision: decision.decision,
      details: { reason: decision.reason },
    });
    return decision;
  }
  return Object.freeze({ authorize });
}
