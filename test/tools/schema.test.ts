import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { validateValue } from '../../src/tools/schema.ts';
import type { JsonSchema } from '../../src/types.ts';

test('校验基础类型并报告实际类型', () => {
  assert.deepEqual(validateValue({ type: 'string' }, 'hi'), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'number' }, 1.5), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'integer' }, 2), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'boolean' }, false), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'null' }, null), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'array' }, [1]), { valid: true, errors: [] });
  assert.deepEqual(validateValue({ type: 'object' }, { a: 1 }), { valid: true, errors: [] });

  assert.deepEqual(validateValue({ type: 'integer' }, 1.5), {
    valid: false,
    errors: ['$: expected integer, got number'],
  });
  assert.deepEqual(validateValue({ type: 'object' }, []), {
    valid: false,
    errors: ['$: expected object, got array'],
  });
  assert.deepEqual(validateValue({ type: 'null' }, undefined), {
    valid: false,
    errors: ['$: expected null, got undefined'],
  });
});

test('校验对象的 required 与嵌套 properties', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      user: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
    required: ['user'],
  };

  assert.equal(validateValue(schema, { user: { name: 'Ada' } }).valid, true);
  assert.deepEqual(validateValue(schema, {}).errors, ['$.user: required property is missing']);
  assert.deepEqual(validateValue(schema, { user: {} }).errors, ['$.user.name: required property is missing']);
  assert.deepEqual(validateValue(schema, { user: { name: 42 } }).errors, [
    '$.user.name: expected string, got number',
  ]);
});

test('校验数组的 items 并带上索引路径', () => {
  const schema: JsonSchema = { type: 'array', items: { type: 'number' } };

  assert.equal(validateValue(schema, [1, 2.5]).valid, true);
  assert.deepEqual(validateValue(schema, [1, 'x', 3]).errors, ['$[1]: expected number, got string']);
});

test('enum 按值相等校验（支持对象与数组）', () => {
  assert.equal(validateValue({ type: 'string', enum: ['a', 'b'] }, 'b').valid, true);
  assert.deepEqual(validateValue({ type: 'string', enum: ['a', 'b'] }, 'c').errors, [
    '$: value is not in enum',
  ]);
  assert.equal(validateValue({ enum: [{ mode: 'fast' }] }, { mode: 'fast' }).valid, true);
  assert.equal(validateValue({ enum: [[1, 2]] }, [1, 2]).valid, true);
  assert.equal(validateValue({ enum: [[1, 2]] }, [1, 3]).valid, false);
});

test('未声明 type 时仍按值形态应用对象与数组约束', () => {
  assert.deepEqual(validateValue({ required: ['x'] }, {}).errors, ['$.x: required property is missing']);
  assert.deepEqual(validateValue({ items: { type: 'string' } }, ['ok', 1]).errors, [
    '$[1]: expected string, got number',
  ]);
});

test('汇总多个字段的错误', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { a: { type: 'string' }, b: { type: 'string' } },
    required: ['a', 'b', 'c'],
  };

  assert.deepEqual(validateValue(schema, { a: 1, b: 2 }).errors, [
    '$.c: required property is missing',
    '$.a: expected string, got number',
    '$.b: expected string, got number',
  ]);
});

test('类型不匹配时停止对该值的深层校验', () => {
  const schema: JsonSchema = { type: 'object', required: ['x'] };

  assert.deepEqual(validateValue(schema, null).errors, ['$: expected object, got null']);
});

test('type 数组匹配任一类型即可', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { a: { type: ['string', 'null'] } },
    required: ['a'],
  };

  assert.equal(validateValue(schema, { a: 'x' }).valid, true);
  assert.equal(validateValue(schema, { a: null }).valid, true);
  assert.deepEqual(validateValue(schema, { a: 1 }).errors, [
    '$.a: expected string|null, got number',
  ]);
});

test('anyOf 与 const 关键字参与校验', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      mode: { const: 'fast' },
      value: {
        anyOf: [{ type: 'string' }, { type: 'number' }],
      },
    },
    required: ['mode', 'value'],
  };

  assert.equal(validateValue(schema, { mode: 'fast', value: 'a' }).valid, true);
  assert.equal(validateValue(schema, { mode: 'fast', value: 1 }).valid, true);
  assert.deepEqual(validateValue(schema, { mode: 'fast', value: true }).errors, [
    '$.value: value does not match any schema in anyOf',
  ]);
  assert.deepEqual(validateValue(schema, { mode: 'slow', value: 'a' }).errors, [
    '$.mode: value does not match const',
  ]);
});
