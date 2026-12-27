import test from "node:test";
import assert from "node:assert/strict";
import { onRequestGet, onRequestPost } from "../functions/api/ai-studio.js";

const context = ({ role, body } = {}) => ({
  data: role ? { authRole: role } : {},
  request: new Request("https://nexus.invalid/api/ai-studio", {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }),
});

test("AI Studio API requires server-established admin authorization", async () => {
  const get = await onRequestGet(context());
  assert.equal(get.status, 403);
  const post = await onRequestPost(context({ body: { action: "plan.preview", proposal: { goal: "x", steps: [] } } }));
  assert.equal(post.status, 403);
});

test("admin receives real adapter readiness and execution remains disabled", async () => {
  const response = await onRequestGet(context({ role: "admin" }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.execution.execution, false);
  assert.equal(body.capabilities.chat, true);
  assert.equal(body.capabilities.planPreview, true);
  assert.equal(body.capabilities.lifecycleActions, false);
  assert.equal(body.capabilities.approvals, false);
  assert.equal(body.capabilities.rollback, false);
  assert.equal(body.adapters.executor, "disabled");
});

test("plan preview uses the validated Planner and never enables execution", async () => {
  const response = await onRequestPost(context({ role: "admin", body: {
    action: "plan.preview",
    proposal: { goal: "Review project status", steps: [{ id: "inspect", tool: "status.read", input: {} }] },
  } }));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.plan.steps[0].id, "inspect");
  assert.equal(body.status, "pending");
  assert.equal(body.executionAllowed, false);
});

test("invalid plan preview is rejected by Planner validation", async () => {
  const response = await onRequestPost(context({ role: "admin", body: {
    action: "plan.preview", proposal: { goal: "", steps: [] },
  } }));
  assert.equal(response.status, 400);
});

test("job, approval, snapshot and audit mutations fail closed without trusted adapters", async () => {
  for (const action of ["job.create", "job.pause", "job.resume", "job.cancel",
    "approval.approve", "approval.reject", "snapshot.rollback", "snapshot.list", "audit.list"]) {
    const response = await onRequestPost(context({ role: "admin", body: { action } }));
    const body = await response.json();
    assert.equal(response.status, 503, action);
    assert.equal(body.executionAllowed, false, action);
    assert.equal(body.error, "capability_unavailable", action);
  }
});
