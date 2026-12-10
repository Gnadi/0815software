/**
 * The part of JSON Schema that tool inputs and structured answers use:
 * `type` (one or a list), `properties`, `required`, `additionalProperties:
 * false`, `items`, `enum`, `const`, string and number bounds. No library
 * (CLAUDE.md rule 6), and no `$ref` — a schema that needs one is refused when
 * it arrives, rather than half-checked later.
 *
 * It serves two purposes. A `response_schema` answer is checked before the
 * caller sees it: a model that answers outside the schema is a 502, never a
 * plausible-looking object the caller trusts. And the mock connection builds
 * the smallest instance a schema allows, so a caller's own tests can run its
 * tool loop offline.
 */

export type Schema = Record<string, unknown>;

const KNOWN = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'description',
  'title',
  'default',
  'format',
  'pattern',
  'examples',
]);

const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/** Why a schema cannot be used, or null. Checked once, where it arrives. */
export function schemaProblem(schema: unknown, path = '$', depth = 0): string | null {
  if (depth > 12) return `${path}: nested too deeply`;
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return `${path}: must be an object`;
  const s = schema as Schema;
  for (const key of Object.keys(s)) {
    if (!KNOWN.has(key)) return `${path}: "${key}" is not supported`;
  }
  const types = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  for (const t of types) if (typeof t !== 'string' || !TYPES.has(t)) return `${path}: unknown type ${JSON.stringify(t)}`;
  if (s.properties !== undefined) {
    if (typeof s.properties !== 'object' || s.properties === null || Array.isArray(s.properties)) return `${path}.properties: must be an object`;
    for (const [name, sub] of Object.entries(s.properties as Record<string, unknown>)) {
      const problem = schemaProblem(sub, `${path}.${name}`, depth + 1);
      if (problem) return problem;
    }
  }
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((r) => typeof r === 'string'))) {
    return `${path}.required: must be a list of names`;
  }
  if (s.items !== undefined) {
    const problem = schemaProblem(s.items, `${path}[]`, depth + 1);
    if (problem) return problem;
  }
  if (s.enum !== undefined && !Array.isArray(s.enum)) return `${path}.enum: must be a list`;
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') {
    return `${path}.additionalProperties: only true or false`;
  }
  return null;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Every way `value` misses `schema`, as `path: problem` lines; empty when it fits. */
export function validate(schema: Schema, value: unknown, path = '$'): string[] {
  const problems: string[] = [];
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
  const actual = typeOf(value);
  if (types.length > 0 && !types.some((t) => t === actual || (t === 'number' && actual === 'integer'))) {
    return [`${path}: expected ${types.join(' or ')}, got ${actual}`];
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) problems.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    problems.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) problems.push(`${path}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) problems.push(`${path}: longer than ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) problems.push(`${path}: below ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) problems.push(`${path}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) problems.push(`${path}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) problems.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => problems.push(...validate(schema.items as Schema, item, `${path}[${i}]`)));
  }
  if (actual === 'object') {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) if (!(name in obj)) problems.push(`${path}.${name}: is required`);
    for (const [name, v] of Object.entries(obj)) {
      if (props[name]) problems.push(...validate(props[name], v, `${path}.${name}`));
      else if (schema.additionalProperties === false) problems.push(`${path}.${name}: is not allowed`);
    }
  }
  return problems;
}

/**
 * The smallest value a schema accepts — what the mock connection answers, so
 * a caller's tool loop and structured-answer handling can run offline.
 */
export function minimalInstance(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const t = Array.isArray(schema.type) ? (schema.type as string[]).find((x) => x !== 'null') ?? 'null' : (schema.type as string | undefined);
  switch (t) {
    case 'string': {
      const min = typeof schema.minLength === 'number' ? schema.minLength : 0;
      return 'x'.repeat(Math.max(min, 1)).slice(0, typeof schema.maxLength === 'number' ? schema.maxLength : undefined);
    }
    case 'integer':
    case 'number':
      return typeof schema.minimum === 'number' ? schema.minimum : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    case 'array': {
      const n = typeof schema.minItems === 'number' ? schema.minItems : 0;
      return Array.from({ length: n }, () => minimalInstance((schema.items ?? {}) as Schema));
    }
    case 'object':
    default: {
      const props = (schema.properties ?? {}) as Record<string, Schema>;
      const out: Record<string, unknown> = {};
      for (const name of (schema.required ?? []) as string[]) out[name] = minimalInstance(props[name] ?? {});
      return out;
    }
  }
}
