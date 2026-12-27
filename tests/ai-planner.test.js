import test from "node:test";
import assert from "node:assert/strict";
import { createPlan } from "../lib/ai-core/planner.js";

test("planner creates a normalized plan without authorizing execution", () => {
  const plan = createPlan({
    planId: "run-001",
    goal: "Inspect the script manager",
    steps: [
      { id: "inspect", tool: "code.inspect", input: { path: "functions/api/scripts.js" } },
      { id: "report", tool: "report.create", dependsOn: ["inspect"] },
    ],
  }, { createdAt: 123 });
  assert.equal(plan.planId, "run-001");
  assert.equal(plan.status, "planned");
  assert.equal(plan.executionAllowed, false);
  assert.equal(plan.stepCount, 2);
  assert.equal(plan.steps[1].dependsOn[0], "inspect");
  assert.equal(plan.steps[0].status, "pending");
});

test("planner rejects missing goals, empty plans and oversized plans", () => {
  assert.throws(() => createPlan({ steps: [{ id: "a", tool: "test.run" }] }), /goal/);
  assert.throws(() => createPlan({ goal: "x", steps: [] }), /at least one step/);
  assert.throws(() => createPlan({ goal: "x", steps: Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, tool: "test.run" })) }), /too many/);
});

test("planner rejects duplicate ids, invalid tools and unknown dependencies", () => {
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "test.run" }, { id: "a", tool: "test.run" }] }), /Duplicate/);
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "Not Valid" }] }), /tool name/);
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "test.run", dependsOn: ["missing"] }] }), /Unknown dependency/);
});

test("planner rejects cyclic and self dependencies", () => {
  assert.throws(() => createPlan({ goal: "x", steps: [
    { id: "a", tool: "test.run", dependsOn: ["b"] },
    { id: "b", tool: "test.run", dependsOn: ["a"] },
  ] }), /cycle/);
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "test.run", dependsOn: ["a"] }] }), /self dependencies/);
});

test("planner rejects prototype-polluting and non-JSON step input", () => {
  const polluted = JSON.parse('{"__proto__":{"admin":true}}');
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "test.run", input: polluted }] }), /forbidden key/);
  assert.throws(() => createPlan({ goal: "x", steps: [{ id: "a", tool: "test.run", input: { value: Infinity } }] }), /Step input/);
});

test("approval hint is metadata only and never overrides future permission checks", () => {
  const plan = createPlan({ goal: "change config", steps: [
    { id: "change", tool: "config.write", requiresApproval: true },
  ] });
  assert.equal(plan.steps[0].approvalHint, true);
  assert.equal(plan.executionAllowed, false);
});
