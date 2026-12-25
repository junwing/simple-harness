import type { JsonSchema, SchemaType } from '../types.ts';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * 按 JSON Schema 子集（type、properties、required、items、enum、anyOf、const）校验值。
 * 未列出的关键字会被忽略；错误路径以 `$` 表示根值。
 */
export function validateValue(schema: JsonSchema, value: unknown): ValidationResult {
  const errors: string[] = [];
  validateNode(schema, value, '$', errors);
  return { valid: errors.length === 0, errors };
}

function validateNode(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  if (schema.type !== undefined && !matchesSchemaType(value, schema.type)) {
    errors.push(`${path}: expected ${formatTypes(schema.type)}, got ${describeType(value)}`);
    return;
  }

  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push(`${path}: value does not match const`);
  }

  if (schema.anyOf !== undefined && !schema.anyOf.some((subSchema) => validateValue(subSchema, value).valid)) {
    errors.push(`${path}: value does not match any schema in anyOf`);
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
          validateNode(childSchema, value[key], `${path}.${key}`, errors);
        }
      }
    }
  }

  const items = schema.items;
  if (Array.isArray(value) && items !== undefined) {
    for (const [index, item] of value.entries()) {
      validateNode(items, item, `${path}[${index}]`, errors);
    }
  }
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
