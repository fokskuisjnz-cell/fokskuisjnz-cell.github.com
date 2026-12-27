import test from "node:test";
import assert from "node:assert/strict";
import { createToolRegistry } from "../lib/ai-core/tool-registry.js";

const definition = (overrides = {}) => ({
  name: "report.create",
  description: "Create a report from validated data",
  inputSchema: {
    type: "object",
    properties: { title: { type: "string", minLength: 1, maxLength: 80 } },
    required: ["title"],
    additionalProperties: false,
  },
  permission: "report.write",
  riskLevel: "low",
  enabled: true,
  ...overrides,
});

test("registry accepts a valid descriptor and validates input before handoff", () => {
  const registry = createToolRegistry();
  registry.registerTool(definition());
  const input = registry.validateToolInput("report.create", { title: "Status" });
  assert.equal(input.title, "Status");
  assert.equal(registry.getTool("report.create").permission, "report.write");
  assert.equal(registry.getTool("report.create").riskLevel, "low");
});

test("registry rejects duplicate tool names", () => {
  const registry = createToolRegistry();
  registry.registerTool(definition());
  assert.throws(() => registry.registerTool(definition()), /already registered/);
});

test("registry rejects tools that are not allowlisted", () => {
  const registry = createToolRegistry();
  assert.throws(() => registry.validateToolInput("unknown.run", {}), /not registered/);
  assert.equal(registry.getTool("unknown.run"), null);
});

test("registry rejects malformed names and invalid input schemas", () => {
  const registry = createToolRegistry();
  assert.throws(() => registry.registerTool(definition({ name: "Remote Exec" })), /Invalid tool name/);
  assert.throws(() => registry.registerTool(definition({ inputSchema: { type: "object", required: ["missing"], properties: {} } })), /required/);
  assert.throws(() => registry.registerTool(definition({ inputSchema: { type: "object", properties: { value: { type: "function" } } } })), /unsupported type/);
  assert.throws(() => registry.registerTool(definition({ inputSchema: { type: "object", properties: { x: { type: "string", unexpected: true } } } })), /unsupported keyword/);
});

test("registry requires valid permission and risk metadata", () => {
  const registry = createToolRegistry();
  assert.throws(() => registry.registerTool(definition({ permission: "" })), /permission metadata/);
  assert.throws(() => registry.registerTool(definition({ riskLevel: "unknown" })), /risk level/);
  assert.throws(() => registry.registerTool(definition({ enabled: "yes" })), /enabled status/);
});

test("registry refuses disabled tools before input validation", () => {
  const registry = createToolRegistry();
  registry.registerTool(definition({ enabled: false }));
  assert.throws(() => registry.validateToolInput("report.create", { title: "Status" }), /disabled/);
});

test("registry rejects schema-invalid input and additional properties", () => {
  const registry = createToolRegistry();
  registry.registerTool(definition());
  assert.throws(() => registry.validateToolInput("report.create", {}), /required/);
  assert.throws(() => registry.validateToolInput("report.create", { title: 42 }), /must be string/);
  assert.throws(() => registry.validateToolInput("report.create", { title: "ok", injected: true }), /not allowed/);
});

test("registry exposes frozen descriptors only and never executes handlers", () => {
  const registry = createToolRegistry();
  const descriptor = registry.registerTool(definition({ handler: () => { throw new Error("must not run"); } }));
  assert.equal(Object.hasOwn(descriptor, "handler"), false);
  assert.equal(Object.hasOwn(registry, "execute"), false);
  assert.equal(Object.isFrozen(descriptor), true);
  assert.equal(Object.isFrozen(registry.listTools()), true);
});
