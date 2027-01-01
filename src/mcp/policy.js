const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function pointerParts(pointer) {
  if (pointer === '') return [];
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) {
    throw new Error('Invalid JSON pointer');
  }
  return pointer.slice(1).split('/').map((part) => {
    if (/~(?![01])/.test(part)) throw new Error('Invalid JSON pointer escape');
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (FORBIDDEN_KEYS.has(key)) throw new Error('Forbidden JSON pointer segment');
    return key;
  });
}

function schemaCheck(value, schema, depth = 0) {
  if (depth > 24 || !plainObject(schema)) return false;

  const supported = new Set([
    'type', 'properties', 'required', 'additionalProperties',
    'items', 'enum', 'const', 'minimum', 'maximum',
    'minLength', 'maxLength', 'minItems', 'maxItems'
  ]);
  if (Object.keys(schema).some((key) => !supported.has(key))) return false;

  if (schema.enum && (!Array.isArray(schema.enum) ||
      !schema.enum.some((item) => Object.is(item, value)))) return false;
  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value)) return false;

  const type = schema.type;
  if (type === 'object') {
    if (!plainObject(value)) return false;
    const properties = schema.properties || {};
    if (!plainObject(properties)) return false;
    if (Array.isArray(schema.required) &&
        schema.required.some((key) => !Object.hasOwn(value, key))) return false;

    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return false;
      if (Object.hasOwn(properties, key)) {
        if (!schemaCheck(value[key], properties[key], depth + 1)) return false;
      } else if (schema.additionalProperties !== true) {
        return false;
      }
    }
    return true;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) return false;
    if (schema.minItems != null && value.length < schema.minItems) return false;
    if (schema.maxItems != null && value.length > schema.maxItems) return false;
    return schema.items ? value.every((item) => schemaCheck(item, schema.items, depth + 1)) : false;
  }

  if (type === 'string') {
    return typeof value === 'string' &&
      (schema.minLength == null || value.length >= schema.minLength) &&
      (schema.maxLength == null || value.length <= schema.maxLength);
  }
  if (type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) &&
      (schema.minimum == null || value >= schema.minimum) &&
      (schema.maximum == null || value <= schema.maximum);
  }
  if (type === 'integer') {
    return Number.isSafeInteger(value) &&
      (schema.minimum == null || value >= schema.minimum) &&
      (schema.maximum == null || value <= schema.maximum);
  }
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

function argumentLeaves(value, path = '') {
  if (plainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      if (path) throw new Error('Empty nested MCP argument containers are not supported');
      return [];
    }
    return entries.flatMap(([key, child]) => {
      if (FORBIDDEN_KEYS.has(key)) throw new Error('Forbidden argument key');
      return argumentLeaves(child, path + '/' + key.replace(/~/g, '~0').replace(/\//g, '~1'));
    });
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new Error('Empty nested MCP argument containers are not supported');
    }
    return value.flatMap((child, index) => argumentLeaves(child, path + '/' + index));
  }
  return [path];
}

export function validateMcpArguments(name, args, policy, definition) {
  if (!plainObject(args)) throw new Error('MCP arguments must be a plain object');
  if (!plainObject(policy) || policy.name !== name) {
    throw new Error('No accepted MCP policy for this tool');
  }
  if (!['read', 'write', 'external'].includes(policy.effect)) {
    throw new Error('MCP policy has no valid effect classification');
  }
  if (typeof policy.effect_evidence !== 'string' || policy.effect_evidence.trim().length < 12) {
    throw new Error('MCP effect classification lacks source-backed authorization');
  }

  const schema = definition?.function?.parameters;
  if (!plainObject(schema) || schema.type !== 'object') {
    throw new Error('MCP tool has no supported input schema');
  }
  if (!schemaCheck(args, schema)) {
    throw new Error('MCP arguments do not satisfy the discovered input schema');
  }

  const rules = policy.argument_policy;
  if (!Array.isArray(rules)) throw new Error('MCP argument policy is missing');

  const covered = new Map();
  for (const rule of rules) {
    if (!plainObject(rule) || typeof rule.path !== 'string' ||
        !['literal', 'reference'].includes(rule.mode) || covered.has(rule.path)) {
      throw new Error('Malformed or duplicate MCP argument policy');
    }
    pointerParts(rule.path);
    covered.set(rule.path, rule);
  }

  const leaves = argumentLeaves(args);
  if (leaves.length !== covered.size ||
      leaves.some((path) => !covered.has(path))) {
    throw new Error('MCP arguments contain paths not explicitly authorized by the plan');
  }

  for (const path of leaves) {
    const rule = covered.get(path);
    const value = pointerParts(path).reduce((current, key) => {
      if (Array.isArray(current)) {
        if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error('Invalid array index');
        return current[Number(key)];
      }
      if (!plainObject(current) || !Object.hasOwn(current, key)) {
        throw new Error('Argument path does not exist');
      }
      return current[key];
    }, args);

    if (rule.mode === 'literal') {
      if (!Array.isArray(rule.values) ||
          !rule.values.some((allowed) => JSON.stringify(allowed) === JSON.stringify(value)) ||
          typeof rule.evidence !== 'string' || rule.evidence.trim().length < 12) {
        throw new Error('MCP literal argument is not explicitly authorized');
      }
    } else {
      throw new Error('Dynamic MCP references are not enabled in this patch');
    }
  }
  return true;
}
