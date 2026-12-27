const ACTIONS = new Set(["read", "write", "delete", "execute"]);
const RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);
const SAFE_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const REQUEST_KEYS = new Set(["identityProof", "action", "resource", "approvalProof"]);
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
    const { action, resourceType, permission, riskLevel, approvalRequired = false } = policy;
    if (!ACTIONS.has(action)) throw new TypeError("Policy action is invalid");
    if (typeof resourceType !== "string" || !SAFE_TOKEN.test(resourceType)) throw new TypeError("Policy resource type is invalid");
    if (typeof permission !== "string" || !/^[a-z][a-z0-9._:-]{0,63}$/.test(permission)) throw new TypeError("Policy permission is invalid");
    if (!RISK_LEVELS.has(riskLevel)) throw new TypeError("Policy risk level is invalid");
    if (typeof approvalRequired !== "boolean") throw new TypeError("Policy approvalRequired must be boolean");
    const key = policyKey(action, resourceType);
    if (normalized.has(key)) throw new TypeError(`Duplicate permission policy: ${key}`);
    normalized.set(key, Object.freeze({ action, resourceType, permission, riskLevel, approvalRequired }));
  }
  return normalized;
}

/**
 * Server-side authorization decision point. Identity and approval proofs are
 * resolved only by trusted callbacks supplied by the application, never by AI
 * proposals or Tool Registry descriptors. This module never executes tools.
 */
export function createPermissionEngine({ resolveActor, verifyApproval, policies = [] } = {}) {
  if (typeof resolveActor !== "function") throw new TypeError("A trusted resolveActor function is required");
  if (verifyApproval !== undefined && typeof verifyApproval !== "function") throw new TypeError("verifyApproval must be a trusted function");
  const policyMap = normalizePolicies(policies);

  async function authorize(request) {
    if (!isPlainObject(request)) return deny("invalid_request");
    for (const key of Object.keys(request)) {
      if (!REQUEST_KEYS.has(key)) return deny("untrusted_request_metadata");
    }
    if (typeof request.identityProof !== "string" || request.identityProof.length < 1 || request.identityProof.length > 4096) return deny("invalid_identity_proof");
    if (!ACTIONS.has(request.action)) return deny("invalid_action");
    if (!isPlainObject(request.resource)) return deny("invalid_resource");
    for (const key of Object.keys(request.resource)) {
      if (!RESOURCE_KEYS.has(key)) return deny("untrusted_resource_metadata");
    }
    const { type, id } = request.resource;
    if (typeof type !== "string" || !SAFE_TOKEN.test(type) || typeof id !== "string" || !SAFE_TOKEN.test(id)) return deny("invalid_resource");

    const policy = policyMap.get(policyKey(request.action, type));
    if (!policy) return deny("no_matching_policy", { action: request.action, resourceType: type });

    let actor;
    try { actor = await resolveActor(request.identityProof); }
    catch { return deny("identity_resolution_failed"); }
    if (!isPlainObject(actor) || typeof actor.id !== "string" || !SAFE_TOKEN.test(actor.id) ||
        actor.active !== true || !Array.isArray(actor.permissions) ||
        actor.permissions.some((permission) => typeof permission !== "string")) {
      return deny("invalid_or_inactive_actor");
    }
    if (!actor.permissions.includes(policy.permission)) {
      return deny("permission_missing", { actorId: actor.id, action: request.action, resourceType: type });
    }

    const approvalRequired = policy.approvalRequired || policy.riskLevel === "high" || policy.riskLevel === "critical";
    const context = Object.freeze({
      actorId: actor.id, action: policy.action,
      resource: Object.freeze({ type, id }), permission: policy.permission,
      riskLevel: policy.riskLevel, approvalRequired,
    });
    if (approvalRequired) {
      if (request.approvalProof === undefined || typeof verifyApproval !== "function") {
        return Object.freeze({ decision: "approval_required", reason: "approval_required", ...context });
      }
      let approved = false;
      try { approved = await verifyApproval(request.approvalProof, context) === true; }
      catch { approved = false; }
      if (!approved) return Object.freeze({ decision: "approval_required", reason: "approval_not_verified", ...context });
    }
    return Object.freeze({ decision: "allow", reason: "authorized", ...context });
  }
  return Object.freeze({ authorize });
}
