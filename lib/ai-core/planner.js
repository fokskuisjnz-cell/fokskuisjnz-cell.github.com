const MAX_STEPS = 12;
const MAX_GOAL_LENGTH = 4000;
const MAX_TITLE_LENGTH = 160;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SAFE_TOOL = /^[a-z][a-z0-9._-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function cloneSafe(value, depth = 0) {
  if (depth > 8) throw new TypeError("Step input is nested too deeply");
  if (value === null || ["string", "boolean"].includes(typeof value)) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 100) throw new TypeError("Step input array is too large");
    return value.map((item) => cloneSafe(item, depth + 1));
  }
  assertPlainObject(value, "Step input");
  const entries = Object.entries(value);
  if (entries.length > 100) throw new TypeError("Step input object is too large");
  const output = Object.create(null);
  for (const [key, item] of entries) {
    if (FORBIDDEN_KEYS.has(key)) throw new TypeError("Step input contains a forbidden key");
    output[key] = cloneSafe(item, depth + 1);
  }
  return output;
}

/**
 * Validate an AI-proposed plan. This module never executes tools or grants permissions.
 * Every tool name remains a proposal until the executor and permission engine authorize it.
 */
export function createPlan(proposal, options = {}) {
  assertPlainObject(proposal, "Plan proposal");
  const goal = typeof proposal.goal === "string" ? proposal.goal.trim() : "";
  if (!goal) throw new TypeError("Plan goal is required");
  if (goal.length > MAX_GOAL_LENGTH) throw new RangeError("Plan goal is too long");

  const steps = proposal.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new TypeError("Plan must contain at least one step");
  }
  if (steps.length > (options.maxSteps || MAX_STEPS)) {
    throw new RangeError("Plan contains too many steps");
  }

  const seen = new Set();
  const normalized = steps.map((step, index) => {
    assertPlainObject(step, `Step ${index + 1}`);
    const id = typeof step.id === "string" ? step.id.trim() : "";
    const tool = typeof step.tool === "string" ? step.tool.trim() : "";
    if (!SAFE_ID.test(id)) throw new TypeError(`Step ${index + 1} has an invalid id`);
    if (seen.has(id)) throw new TypeError(`Duplicate step id: ${id}`);
    seen.add(id);
    if (!SAFE_TOOL.test(tool)) throw new TypeError(`Step ${id} has an invalid tool name`);
    const title = typeof step.title === "string" && step.title.trim()
      ? step.title.trim().slice(0, MAX_TITLE_LENGTH)
      : tool;
    const dependsOn = step.dependsOn === undefined ? [] : step.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.some((item) => typeof item !== "string")) {
      throw new TypeError(`Step ${id} has invalid dependencies`);
    }
    if (new Set(dependsOn).size !== dependsOn.length || dependsOn.includes(id)) {
      throw new TypeError(`Step ${id} has duplicate or self dependencies`);
    }
    if (typeof step.requiresApproval !== "undefined" && typeof step.requiresApproval !== "boolean") {
      throw new TypeError(`Step ${id} has invalid approval flag`);
    }
    return Object.freeze({
      id,
      title,
      tool,
      input: cloneSafe(step.input === undefined ? {} : step.input),
      dependsOn: Object.freeze([...dependsOn]),
      // This is only a planning hint; the Permission Engine must independently decide.
      approvalHint: step.requiresApproval === true,
      status: "pending",
    });
  });

  for (const step of normalized) {
    for (const dependency of step.dependsOn) {
      if (!seen.has(dependency)) throw new TypeError(`Unknown dependency "${dependency}" in step "${step.id}"`);
    }
  }

  // Reject cycles with a topological walk. Forward dependencies are allowed.
  const byId = new Map(normalized.map((step) => [step.id, step]));
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new TypeError("Plan dependencies contain a cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  }
  for (const step of normalized) visit(step.id);

  const planId = typeof proposal.planId === "string" && SAFE_ID.test(proposal.planId)
    ? proposal.planId
    : (typeof options.planId === "string" && SAFE_ID.test(options.planId) ? options.planId : null);

  return Object.freeze({
    planId,
    goal,
    status: "planned",
    steps: Object.freeze(normalized),
    stepCount: normalized.length,
    createdAt: Number.isFinite(options.createdAt) ? options.createdAt : null,
    executionAllowed: false,
  });
}
