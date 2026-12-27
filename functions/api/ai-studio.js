import { createPlan } from "../../lib/ai-core/planner.js";
import { isTrustedProductionActorContext } from "../../lib/ai-core/trusted-identity.js";

const unavailable = Object.freeze({
  enabled: false,
  reason: "trusted_production_storage_and_audit_adapters_unavailable",
});
function response(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
function isAdmin(context) {
  return context?.data?.authRole === "admin";
}
function hasTrustedActor(context) {
  return isTrustedProductionActorContext(context?.data?.trustedActor);
}
export async function onRequestGet(context) {
  if (!isAdmin(context)) return response({ ok: false, error: "admin_authorization_required" }, 403);
  return response({
    ok: true, mode: "assistant", execution: unavailable,
    adapters: {
      planner: "available", toolRegistry: "library_only",
      permissionEngine: "trusted_actor_context_required",
      executor: "disabled", runManager: "mock_test_only",
      approvalEngine: "mock_test_only", snapshotManager: "mock_test_only", audit: "mock_test_only",
    },
    capabilities: {
      chat: true, planPreview: true, jobs: false, lifecycleActions: false,
      approvals: false, snapshots: false, rollback: false, auditHistory: false,
      operator: false, autonomous: false,
    },
  });
}
export async function onRequestPost(context) {
  if (!isAdmin(context)) return response({ ok: false, error: "admin_authorization_required" }, 403);
  let body;
  try { body = await context.request.json(); }
  catch { return response({ ok: false, error: "invalid_json" }, 400); }
  if (body?.action === "plan.preview") {
    try {
      const plan = createPlan(body.proposal);
      return response({
        ok: true, plan, status: "pending", executionAllowed: false, mode: "assistant",
        notice: "Preview only. No Job was persisted and no Tool was executed.",
      });
    } catch (error) {
      return response({ ok: false, error: error instanceof Error ? error.message : "invalid_plan" }, 400);
    }
  }
  const supported = new Set([
    "job.create", "job.pause", "job.resume", "job.cancel",
    "approval.approve", "approval.reject", "snapshot.list", "snapshot.rollback", "audit.list",
  ]);
  if (supported.has(body?.action)) {
    if (!hasTrustedActor(context)) return response({ ok: false, error: "trusted_session_required" }, 401);
    return response({
      ok: false, error: "capability_unavailable", reason: unavailable.reason, executionAllowed: false,
    }, 503);
  }
  return response({ ok: false, error: "unsupported_action" }, 400);
}
