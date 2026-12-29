import type { JsonSchema, SchemaType } from '../types.ts';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * 按 JSON Schema 子集校验值：type、properties、required、items、maxItems、enum、anyOf、oneOf、allOf、not、const、
 * $ref（本地 $defs / definitions 指针）、additionalProperties，以及常用数值 / 字符串约束。
 * 错误路径以 `$` 表示根值；未列出的关键字（如 format）按规范作为注解忽略。
 * 无法解析 / 成环的 `$ref`、元组 `items` 与非法 `pattern` 按校验失败处理，不静默放行。
 */
export function validateValue(schema: JsonSchema, value: unknown): ValidationResult {
  const errors: string[] = [];
  validateNode(schema, value, '$', errors, schema, new Set());
  return { valid: errors.length === 0, errors };
}

/**
 * 注册期静态检查 schema 形态：提前暴露会让任何入参都校验失败的缺陷
 * （元组 items、无法解析或成环的 $ref、非法 pattern 等），避免工具注册成功后每次调用必然失败。
 */
export function validateSchema(schema: JsonSchema): string[] {
  const errors: string[] = [];
  checkSchemaNode(schema, schema, '$', errors, new Set());
  return errors;
}

function checkSchemaNode(
  rawSchema: unknown,
  root: JsonSchema,
  path: string,
  errors: string[],
  visited: Set<object>,
): void {
  // JSON Schema 允许布尔子 schema：true 不约束、false 恒拒绝，均属合法写法。
  if (typeof rawSchema === 'boolean') {
    return;
  }
  if (!isRecord(rawSchema)) {
    errors.push(`${path}: invalid schema`);
    return;
  }
  if (visited.has(rawSchema)) {
    return;
  }
  visited.add(rawSchema);

  const resolved = resolveSchemaRef(rawSchema as JsonSchema, root, new Set());
  if ('error' in resolved) {
    errors.push(`${path}: ${resolved.error}`);
    return;
  }
  const schema = resolved.schema;
  if (typeof schema === 'boolean') {
    return;
  }
  if (schema !== rawSchema) {
    if (visited.has(schema)) {
      return;
    }
    visited.add(schema);
  }

  if (schema.type !== undefined && !isValidTypeSpec(schema.type)) {
    errors.push(`${path}.type: invalid schema type ${JSON.stringify(schema.type)}`);
  }

  if (Array.isArray(schema.items)) {
    errors.push(`${path}: tuple items schema is not supported`);
  } else if (schema.items !== undefined) {
    checkSchemaNode(schema.items, root, `${path}.items`, errors, visited);
  }

  if (schema.pattern !== undefined && matchesPattern('', schema.pattern) === undefined) {
    errors.push(`${path}: invalid schema pattern ${JSON.stringify(schema.pattern)}`);
  }

  if (schema.required !== undefined) {
    const required: unknown = schema.required;
    if (
      !Array.isArray(required) ||
      required.some((key) => typeof key !== 'string' || key === '')
    ) {
      errors.push(`${path}.required: must be an array of non-empty strings`);
    }
  }

  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    errors.push(`${path}.enum: must be an array`);
  }

  if (schema.maxItems !== undefined) {
    const maxItems: unknown = schema.maxItems;
    if (typeof maxItems !== 'number' || !Number.isInteger(maxItems) || maxItems < 0) {
      errors.push(`${path}.maxItems: must be a non-negative integer`);
    }
  }

  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) {
      errors.push(`${path}.properties: must be an object`);
    } else {
      for (const [key, childSchema] of Object.entries(schema.properties)) {
        checkSchemaNode(childSchema, root, `${path}.properties.${key}`, errors, visited);
      }
    }
  }

  if (schema.additionalProperties !== undefined) {
    const additional: unknown = schema.additionalProperties;
    if (typeof additional !== 'boolean' && !isRecord(additional)) {
      errors.push(`${path}.additionalProperties: must be a boolean or object`);
    } else if (isRecord(additional)) {
      checkSchemaNode(additional, root, `${path}.additionalProperties`, errors, visited);
    }
  }

  for (const keyword of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[keyword];
    if (branches === undefined) {
      continue;
    }
    if (!Array.isArray(branches)) {
      errors.push(`${path}.${keyword}: must be an array`);
      continue;
    }
    for (const [index, branch] of branches.entries()) {
      checkSchemaNode(branch, root, `${path}.${keyword}[${index}]`, errors, visited);
    }
  }
  if (schema.not !== undefined) {
    const notSchema: unknown = schema.not;
    if (notSchema === true || (isRecord(notSchema) && isUnconstrainedSchema(notSchema))) {
      errors.push(`${path}.not: schema matches every value, so not always fails`);
    } else {
      checkSchemaNode(notSchema, root, `${path}.not`, errors, visited);
    }
  }
}

/**
 * 校验前把模型以字符串形式传入的标量参数按 schema 归一化（如 `{"offset": "201"}`、`{"overwrite": "true"}`）。
 * 仅在 schema 本身不接受字符串时生效，不修改入参对象；`validateValue` 仍保持严格类型校验。
 * 只处理带明确 type 的标量以及 properties / items / $ref；anyOf / oneOf / allOf 与
 * additionalProperties 子 schema 不做归一化，仍由 validateValue 按严格类型校验；
 * 数字字符串拒绝多余前导零（如 "007"），避免把编号类值静默改写为 7。
 */
export function coerceToolArguments(
  schema: JsonSchema,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const coerced = coerceValueBySchema(schema, schema, input);
  return isRecord(coerced) ? coerced : input;
}

function coerceValueBySchema(
  rawSchema: JsonSchema | boolean,
  root: JsonSchema,
  value: unknown,
): unknown {
  if (typeof rawSchema === 'boolean') {
    return value;
  }
  const resolved = resolveSchemaRef(rawSchema, root, new Set());
  if ('error' in resolved || typeof resolved.schema === 'boolean') {
    return value;
  }
  const schema = resolved.schema;

  if (typeof value === 'string') {
    const parsed = parseScalarString(value, schema.type);
    return parsed === undefined ? value : parsed;
  }

  if (isRecord(value) && schema.properties !== undefined) {
    let copy: Record<string, unknown> | undefined;
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key)) {
        continue;
      }
      const next = coerceValueBySchema(childSchema, root, value[key]);
      if (next !== value[key]) {
        copy ??= { ...value };
        copy[key] = next;
      }
    }
    return copy ?? value;
  }

  if (Array.isArray(value) && schema.items !== undefined && !Array.isArray(schema.items)) {
    let copy: unknown[] | undefined;
    for (const [index, item] of value.entries()) {
      const next = coerceValueBySchema(schema.items, root, item);
      if (next !== item) {
        copy ??= [...value];
        copy[index] = next;
      }
    }
    return copy ?? value;
  }

  return value;
}

// 数字字符串归一化规则：拒绝多余前导零；integer 目前只接受十进制整数写法，
// "1e3" / "1.0" 等指数或小数零写法是否视为 integer 待评审确认（暂不归一化）。
const INTEGER_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/;
const NUMBER_STRING_PATTERN = /^-?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseScalarString(
  value: string,
  type: SchemaType | SchemaType[] | undefined,
): number | boolean | undefined {
  if (type === undefined) {
    return undefined;
  }
  const types = Array.isArray(type) ? type : [type];
  // schema 本身接受字符串时按字符串处理，避免把合法文本误转成数字或布尔值。
  if (types.includes('string')) {
    return undefined;
  }
  if (types.includes('boolean')) {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  if (types.includes('integer') && INTEGER_STRING_PATTERN.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  if (types.includes('number') && NUMBER_STRING_PATTERN.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function validateNode(
  rawSchema: JsonSchema | boolean,
  value: unknown,
  path: string,
  errors: string[],
  root: JsonSchema,
  activeRefs: Set<string>,
): void {
  if (rawSchema === true) {
    return;
  }
  if (rawSchema === false) {
    errors.push(`${path}: schema is false`);
    return;
  }
  if (!isRecord(rawSchema)) {
    errors.push(`${path}: invalid schema`);
    return;
  }
  const resolved = resolveSchemaRef(rawSchema, root, activeRefs);
  if ('error' in resolved) {
    errors.push(`${path}: ${resolved.error}`);
    return;
  }
  const schema = resolved.schema;
  if (typeof schema === 'boolean') {
    if (!schema) {
      errors.push(`${path}: schema is false`);
    }
    return;
  }

  if (schema.type !== undefined) {
    if (!isValidTypeSpec(schema.type)) {
      errors.push(`${path}: invalid schema type ${JSON.stringify(schema.type)}`);
      return;
    }
    if (!matchesSchemaType(value, schema.type)) {
      errors.push(`${path}: expected ${formatTypes(schema.type)}, got ${describeType(value)}`);
      return;
    }
  }

  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push(`${path}: value does not match const`);
  }

  const matchesSubSchema = (subSchema: JsonSchema | boolean): boolean => {
    const subErrors: string[] = [];
    validateNode(subSchema, value, path, subErrors, root, new Set());
    return subErrors.length === 0;
  };

  if (schema.anyOf !== undefined && !schema.anyOf.some(matchesSubSchema)) {
    errors.push(`${path}: value does not match any schema in anyOf`);
  }
  if (schema.oneOf !== undefined && schema.oneOf.filter(matchesSubSchema).length !== 1) {
    errors.push(`${path}: value must match exactly one schema in oneOf`);
  }
  if (schema.allOf !== undefined) {
    for (const subSchema of schema.allOf) {
      validateNode(subSchema, value, path, errors, root, new Set());
    }
  }
  if (schema.not !== undefined && matchesSubSchema(schema.not)) {
    errors.push(`${path}: value must not match schema in not`);
  }

  const allowed = schema.enum;
  if (allowed !== undefined && !allowed.some((candidate) => deepEqual(candidate, value))) {
    errors.push(`${path}: value is not in enum`);
  }

  if (isRecord(value)) {
    const required = schema.required;
    if (required !== undefined) {
      for (const key of required) {
        if (!Object.hasOwn(value, key)) {
          errors.push(`${path}.${key}: required property is missing`);
        }
      }
    }

    const properties = schema.properties;
    if (properties !== undefined) {
      for (const [key, childSchema] of Object.entries(properties)) {
        if (Object.hasOwn(value, key)) {
          validateNode(childSchema, value[key], `${path}.${key}`, errors, root, new Set());
        }
      }
    }

    const additional = schema.additionalProperties;
    if (additional !== undefined) {
      for (const [key, child] of Object.entries(value)) {
        if (properties !== undefined && Object.hasOwn(properties, key)) {
          continue;
        }
        if (additional === false) {
          errors.push(`${path}.${key}: additional property is not allowed`);
        } else if (isRecord(additional)) {
          validateNode(additional as JsonSchema, child, `${path}.${key}`, errors, root, new Set());
        }
      }
    }
  }

  const items: unknown = schema.items;
  if (Array.isArray(items)) {
    errors.push(`${path}: tuple items schema is not supported`);
  } else if (Array.isArray(value) && items !== undefined) {
    for (const [index, item] of value.entries()) {
      validateNode(items as JsonSchema | boolean, item, `${path}[${index}]`, errors, root, new Set());
    }
  }

  if (Array.isArray(value) && schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push(`${path}: array has more than maxItems ${schema.maxItems} items`);
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: number is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: number is greater than maximum ${schema.maximum}`);
    }
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      errors.push(`${path}: string is shorter than minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      errors.push(`${path}: string is longer than maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const matched = matchesPattern(value, schema.pattern);
      if (matched === undefined) {
        errors.push(`${path}: invalid schema pattern ${JSON.stringify(schema.pattern)}`);
      } else if (!matched) {
        errors.push(`${path}: string does not match pattern`);
      }
    }
  }
}

type SchemaRefResolution = { schema: JsonSchema | boolean } | { error: string };

/**
 * 解析本地 `$ref`（`#/$defs/...` 或 `#/definitions/...`）。
 * 无法解析或同一节点上的引用链成环时返回错误；跨节点递归 schema 仍可正常校验。
 */
function resolveSchemaRef(
  schema: JsonSchema,
  root: JsonSchema,
  activeRefs: Set<string>,
): SchemaRefResolution {
  let current: JsonSchema | boolean = schema;
  while (typeof current !== 'boolean' && current.$ref !== undefined) {
    const ref = current.$ref;
    if (typeof ref !== 'string') {
      return { error: 'schema $ref must be a string' };
    }
    if (activeRefs.has(ref)) {
      return { error: `circular $ref "${ref}"` };
    }
    const target = resolveLocalRef(root, ref);
    if (target === undefined) {
      return { error: `unresolvable $ref "${ref}"` };
    }
    activeRefs.add(ref);
    current = target;
  }
  return { schema: current };
}

function resolveLocalRef(root: JsonSchema, ref: string): JsonSchema | boolean | undefined {
  if (ref === '#') {
    return root;
  }
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return isRecord(current) || typeof current === 'boolean'
    ? (current as JsonSchema | boolean)
    : undefined;
}

function matchesPattern(value: string, pattern: unknown): boolean | undefined {
  if (typeof pattern !== 'string') {
    return undefined;
  }
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return undefined;
  }
}

const SCHEMA_TYPES = new Set<string>([
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'null',
]);

const SCHEMA_KEYWORDS = new Set<string>([
  'type',
  'properties',
  'required',
  'items',
  'maxItems',
  'enum',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'const',
  '$ref',
  'additionalProperties',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
]);

function isValidTypeSpec(type: unknown): boolean {
  if (typeof type === 'string') {
    return SCHEMA_TYPES.has(type);
  }
  if (Array.isArray(type)) {
    return type.length > 0 && type.every((item) => typeof item === 'string' && SCHEMA_TYPES.has(item));
  }
  return false;
}

/** 不含任何约束关键字（仅注解 / $defs 等）的 schema 会匹配任意值。 */
function isUnconstrainedSchema(schema: Record<string, unknown>): boolean {
  return !Object.keys(schema).some((key) => SCHEMA_KEYWORDS.has(key));
}

function matchesSchemaType(value: unknown, type: SchemaType | SchemaType[]): boolean {
  if (Array.isArray(type)) {
    return type.some((candidate) => matchesType(value, candidate));
  }
  return matchesType(value, type);
}

function formatTypes(type: SchemaType | SchemaType[]): string {
  return Array.isArray(type) ? type.join('|') : type;
}

function matchesType(value: unknown, type: SchemaType): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
  }
}

function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    return (
      leftKeys.length === Object.keys(right).length &&
      leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
    );
  }
  return false;
}
