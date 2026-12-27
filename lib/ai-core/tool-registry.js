const SAFE_TOOL_NAME = /^[a-z][a-z0-9._-]{0,63}$/;
const RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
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

function cloneJson(value, depth = 0) {
  if (depth > 8) throw new TypeError("Input is nested too deeply");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 100) throw new TypeError("Input array is too large");
    return value.map((item) => cloneJson(item, depth + 1));
  }
  assertPlainObject(value, "Input");
  const entries = Object.entries(value);
  if (entries.length > 100) throw new TypeError("Input object is too large");
  const result = Object.create(null);
  for (const [key, item] of entries) {
    if (FORBIDDEN_KEYS.has(key)) throw new TypeError("Input contains a forbidden key");
    result[key] = cloneJson(item, depth + 1);
  }
  return result;
}

function freezeDeep(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freezeDeep(item);
    Object.freeze(value);
  }
  return value;
}

function validateSchemaDefinition(schema, depth = 0) {
  if (depth > 8) throw new TypeError("Input schema is nested too deeply");
  assertPlainObject(schema, "Input schema");
  if (!SCHEMA_TYPES.has(schema.type)) throw new TypeError("Input schema has an unsupported type");
  const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "minLength", "maxLength", "minimum", "maximum"]);
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key) || FORBIDDEN_KEYS.has(key)) throw new TypeError(`Input schema has unsupported keyword: ${key}`);
  }
  if (schema.type === "object") {
    const properties = schema.properties === undefined ? {} : schema.properties;
    assertPlainObject(properties, "Schema properties");
    if (Object.keys(properties).length > 100) throw new TypeError("Too many schema properties");
    for (const [key, child] of Object.entries(properties)) {
      if (FORBIDDEN_KEYS.has(key)) throw new TypeError("Schema contains a forbidden property");
      validateSchemaDefinition(child, depth + 1);
    }
    const required = schema.required === undefined ? [] : schema.required;
    if (!Array.isArray(required) || required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key)) || new Set(required).size !== required.length) {
      throw new TypeError("Schema required must contain unique declared property names");
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
      throw new TypeError("Schema additionalProperties must be boolean");
    }
  } else if (schema.type === "array") {
    if (!schema.items) throw new TypeError("Array schema requires an items schema");
    validateSchemaDefinition(schema.items, depth + 1);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 100)) {
    throw new TypeError("Schema enum must be a non-empty bounded array");
  }
  for (const key of ["minLength", "maxLength", "minimum", "maximum"]) {
    if (schema[key] !== undefined && (!Number.isFinite(schema[key]) || schema[key] < 0)) {
      throw new TypeError(`Schema ${key} must be a non-negative finite number`);
    }
  }
  if (schema.minLength !== undefined && schema.maxLength !== undefined && schema.minLength > schema.maxLength) {
    throw new TypeError("Schema minLength exceeds maxLength");
  }
  if (schema.minimum !== undefined && schema.maximum !== undefined && schema.minimum > schema.maximum) {
    throw new TypeError("Schema minimum exceeds maximum");
  }
  return freezeDeep(cloneJson(schema));
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function assertMatchesSchema(value, schema, path = "input", depth = 0) {
  if (depth > 8) throw new TypeError(`${path} is nested too deeply`);
  if (!matchesType(value, schema.type)) throw new TypeError(`${path} must be ${schema.type}`);
  if (schema.enum && !schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) {
    throw new TypeError(`${path} is not an allowed value`);
  }
  if (schema.type === "object") {
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) throw new TypeError(`${path}.${key} is required`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new TypeError(`${path} contains a forbidden key`);
      if (!Object.hasOwn(schema.properties || {}, key)) {
        if (schema.additionalProperties === false) throw new TypeError(`${path}.${key} is not allowed`);
      } else {
        assertMatchesSchema(item, schema.properties[key], `${path}.${key}`, depth + 1);
      }
    }
  } else if (schema.type === "array") {
    if (value.length > 100) throw new TypeError(`${path} is too large`);
    value.forEach((item, index) => assertMatchesSchema(item, schema.items, `${path}[${index}]`, depth + 1));
  } else if (schema.type === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) throw new TypeError(`${path} is too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) throw new TypeError(`${path} is too long`);
  } else if (schema.type === "number" || schema.type === "integer") {
    if (schema.minimum !== undefined && value < schema.minimum) throw new TypeError(`${path} is below minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) throw new TypeError(`${path} is above maximum`);
  }
}

/**
 * An allowlist of inert tool descriptors. It validates metadata and inputs only;
 * it deliberately has no handler, dispatch, eval, or execution interface.
 */
export function createToolRegistry() {
  const tools = new Map();

  function registerTool(definition) {
    assertPlainObject(definition, "Tool definition");
    const { name, description, inputSchema, permission, riskLevel, enabled } = definition;
    if (typeof name !== "string" || !SAFE_TOOL_NAME.test(name)) throw new TypeError("Invalid tool name");
    if (tools.has(name)) throw new TypeError(`Tool already registered: ${name}`);
    if (typeof description !== "string" || !description.trim() || description.length > 500) {
      throw new TypeError("Tool description is required and must be at most 500 characters");
    }
    if (typeof permission !== "string" || !/^[a-z][a-z0-9._:-]{0,63}$/.test(permission)) {
      throw new TypeError("Tool permission metadata is invalid");
    }
    if (!RISK_LEVELS.has(riskLevel)) throw new TypeError("Tool risk level is invalid");
    if (typeof enabled !== "boolean") throw new TypeError("Tool enabled status must be boolean");
    const schema = validateSchemaDefinition(inputSchema);
    if (schema.type !== "object") throw new TypeError("Tool input schema root must be an object");
    const descriptor = freezeDeep({
      name, description: description.trim(), inputSchema: schema, permission, riskLevel, enabled,
    });
    tools.set(name, descriptor);
    return descriptor;
  }

  function getTool(name) {
    if (typeof name !== "string" || !SAFE_TOOL_NAME.test(name)) throw new TypeError("Invalid tool name");
    return tools.get(name) || null;
  }

  function validateToolInput(name, input) {
    const tool = getTool(name);
    if (!tool) throw new TypeError(`Tool is not registered: ${name}`);
    if (!tool.enabled) throw new Error(`Tool is disabled: ${name}`);
    const safeInput = cloneJson(input);
    assertMatchesSchema(safeInput, tool.inputSchema);
    return safeInput;
  }

  function listTools() {
    return Object.freeze([...tools.values()]);
  }

  return Object.freeze({ registerTool, getTool, validateToolInput, listTools });
}
