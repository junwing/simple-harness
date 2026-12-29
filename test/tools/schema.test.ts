import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as harness from '../../src/index.ts';
import { coerceToolArguments, validateSchema, validateValue } from '../../src/tools/schema.ts';
import type { JsonSchema, SchemaType } from '../../src/types.ts';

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

test('coerceToolArguments：按 schema 把数字与布尔字符串转为对应类型且不改动原对象', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: {
      offset: { type: 'integer', minimum: 1 },
      scale: { type: 'number' },
      name: { type: 'string' },
      flexible: { type: ['string', 'integer'] },
      overwrite: { type: 'boolean' },
      replaceAll: { type: 'boolean' },
      nested: {
        type: 'object',
        properties: { limit: { type: 'integer' } },
      },
      items: { type: 'array', items: { type: 'integer' } },
    },
  };
  const input = {
    offset: '201',
    scale: '1.5',
    name: '201',
    flexible: '7',
    overwrite: 'true',
    replaceAll: 'false',
    nested: { limit: '50' },
    items: ['1', '2'],
  };

  const output = coerceToolArguments(schema, input);
  assert.deepEqual(output, {
    offset: 201,
    scale: 1.5,
    name: '201',
    flexible: '7',
    overwrite: true,
    replaceAll: false,
    nested: { limit: 50 },
    items: [1, 2],
  });
  // 不修改原始入参对象，便于调用方保留模型原始输出。
  assert.equal(input.offset, '201');
  assert.equal(input.overwrite, 'true');
  assert.deepEqual(validateValue(schema, output).errors, []);

  // 无法安全转换的字符串保持原样，仍由严格校验报错。
  const invalid = coerceToolArguments(schema, {
    offset: '2.5',
    scale: 'NaN',
    overwrite: 'yes',
    items: ['bad'],
  });
  assert.deepEqual(invalid, { offset: '2.5', scale: 'NaN', overwrite: 'yes', items: ['bad'] });
  assert.equal(validateValue(schema, invalid).valid, false);

  // 前导零等格式敏感值不被静默改写，仍按严格校验拒绝。
  const leadingZeroSchema: JsonSchema = {
    type: 'object',
    properties: { code: { type: 'integer' }, ratio: { type: 'number' } },
  };
  const leadingZero = coerceToolArguments(leadingZeroSchema, {
    code: '007',
    ratio: '01.5',
  });
  assert.deepEqual(leadingZero, { code: '007', ratio: '01.5' });
  assert.equal(validateValue(leadingZeroSchema, leadingZero).valid, false);

  // 当前 integer 仅接受十进制整数写法；指数 / 小数零写法是否归一化待与评审确认。
  const exponent = coerceToolArguments(leadingZeroSchema, { code: '1e3', ratio: '1e3' });
  assert.deepEqual(exponent, { code: '1e3', ratio: 1000 });
});

test('公共入口导出 coerceToolArguments 供自建 agent loop 复用', () => {
  assert.equal(harness.coerceToolArguments, coerceToolArguments);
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

test('本地 $ref / $defs 解析并校验引用目标', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { filter: { $ref: '#/$defs/Filter' } },
    required: ['filter'],
    $defs: {
      Filter: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1 } },
        required: ['limit'],
      },
    },
  };

  assert.equal(validateValue(schema, { filter: { limit: 5 } }).valid, true);
  assert.deepEqual(validateValue(schema, { filter: {} }).errors, [
    '$.filter.limit: required property is missing',
  ]);
  assert.deepEqual(validateValue(schema, { filter: { limit: 0 } }).errors, [
    '$.filter.limit: number is less than minimum 1',
  ]);

  const cyclic: JsonSchema = {
    $defs: { A: { $ref: '#/$defs/B' }, B: { $ref: '#/$defs/A' } },
    $ref: '#/$defs/A',
  };
  const cyclicResult = validateValue(cyclic, 'anything');
  assert.equal(cyclicResult.valid, false);
  assert.deepEqual(cyclicResult.errors, ['$: circular $ref "#/$defs/A"']);
});

test('无法解析的 $ref、元组 items 与非法 pattern 产生校验错误而非放行', () => {
  const remote = validateValue({ $ref: 'https://example.com/s.json' }, { any: 1 });
  assert.equal(remote.valid, false);
  assert.deepEqual(remote.errors, ['$: unresolvable $ref "https://example.com/s.json"']);

  const missing = validateValue({ $ref: '#/$defs/Missing' }, 'x');
  assert.equal(missing.valid, false);
  assert.deepEqual(missing.errors, ['$: unresolvable $ref "#/$defs/Missing"']);

  const selfCycle = validateValue(
    { $defs: { Node: { $ref: '#/$defs/Node' } }, $ref: '#/$defs/Node' },
    'x',
  );
  assert.equal(selfCycle.valid, false);
  assert.deepEqual(selfCycle.errors, ['$: circular $ref "#/$defs/Node"']);

  const tupleItems = validateValue(
    {
      type: 'array',
      items: [{ type: 'string' }, { type: 'number' }] as unknown as JsonSchema,
    },
    ['a', 1],
  );
  assert.equal(tupleItems.valid, false);
  assert.deepEqual(tupleItems.errors, ['$: tuple items schema is not supported']);

  const badPattern = validateValue({ type: 'string', pattern: '([' }, 'x');
  assert.equal(badPattern.valid, false);
  assert.deepEqual(badPattern.errors, ['$: invalid schema pattern "(["']);
});

test('validateSchema 在注册前静态发现会导致调用必然失败的 schema 缺陷', () => {
  assert.deepEqual(
    validateSchema({ type: 'object', properties: { name: { type: 'string' } } }),
    [],
  );
  // 跨节点递归 schema 合法，不应误报为成环
  assert.deepEqual(
    validateSchema({
      type: 'object',
      properties: { root: { $ref: '#/$defs/Node' } },
      $defs: {
        Node: {
          type: 'object',
          properties: { next: { $ref: '#/$defs/Node' } },
        },
      },
    }),
    [],
  );
  assert.equal(
    validateSchema({ type: 'array', items: [{ type: 'string' }] as unknown as JsonSchema }).some(
      (error) => error.includes('tuple items'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ $ref: 'https://example.com/s.json' }).some((error) =>
      error.includes('unresolvable $ref'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ $defs: { A: { $ref: '#/$defs/A' } }, $ref: '#/$defs/A' }).some((error) =>
      error.includes('circular $ref'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ type: 'string', pattern: '([' }).some((error) =>
      error.includes('invalid schema pattern'),
    ),
    true,
  );
  assert.equal(
    validateSchema({
      type: 'object',
      properties: { any: { anyOf: [{ type: 'string', pattern: '([' }] } },
    }).some((error) => error.includes('invalid schema pattern')),
    true,
  );
});

test('validateSchema 校验 type 取值与 not 恒失败形态，并接受布尔子 schema', () => {
  assert.equal(
    validateSchema({
      type: 'object',
      properties: { a: { type: 'strng' as unknown as SchemaType } },
    }).some((error) => error.includes('invalid schema type')),
    true,
  );
  assert.equal(
    validateSchema({ type: ['object', 'strng'] as unknown as SchemaType[] }).some((error) =>
      error.includes('invalid schema type'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ type: [] as unknown as SchemaType[] }).some((error) =>
      error.includes('invalid schema type'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ type: 'object', not: {} }).some((error) => error.includes('.not')),
    true,
  );
  assert.equal(
    validateSchema({ type: 'object', not: true }).some((error) => error.includes('.not')),
    true,
  );
  // 合法布尔子 schema 不应被判 invalid schema
  assert.deepEqual(
    validateSchema({
      type: 'object',
      properties: { a: true, b: false },
      items: true,
      not: false,
    }),
    [],
  );
});

test('validateValue 支持布尔子 schema（true 不约束、false 恒拒绝）', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { a: true, b: false },
  };
  assert.deepEqual(validateValue(schema, { a: 1 }), { valid: true, errors: [] });
  const rejected = validateValue(schema, { b: 1 });
  assert.equal(rejected.valid, false);
  assert.match(rejected.errors.join(';'), /schema is false/);

  const refToFalse: JsonSchema = {
    $defs: { never: false },
    $ref: '#/$defs/never',
  };
  assert.equal(validateValue(refToFalse, 'anything').valid, false);
});

test('validateSchema 检查 required / enum / properties / additionalProperties 形态', () => {
  assert.equal(
    validateSchema({ type: 'object', required: 5 as unknown as string[] }).some((error) =>
      error.includes('required'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ type: 'object', required: { a: 1 } as unknown as string[] }).some((error) =>
      error.includes('required'),
    ),
    true,
  );
  assert.equal(
    validateSchema({ type: 'object', required: [''] }).some((error) => error.includes('required')),
    true,
  );
  assert.equal(
    validateSchema({ enum: 'x' as unknown as unknown[] }).some((error) => error.includes('enum')),
    true,
  );
  assert.equal(
    validateSchema({
      type: 'object',
      properties: 'ab' as unknown as Record<string, JsonSchema>,
    }).some((error) => error.includes('properties')),
    true,
  );
  assert.equal(
    validateSchema({
      type: 'object',
      additionalProperties: 5 as unknown as boolean,
    }).some((error) => error.includes('additionalProperties')),
    true,
  );
  assert.equal(
    validateSchema({ anyOf: {} as unknown as JsonSchema[] }).some((error) =>
      error.includes('anyOf'),
    ),
    true,
  );
  assert.deepEqual(
    validateSchema({
      type: 'object',
      required: ['a'],
      enum: [1, 'x'],
      properties: { a: { type: 'string' } },
      additionalProperties: false,
    }),
    [],
  );
});

test('maxItems 参与数组长度校验与注册期形态检查', () => {
  const schema: JsonSchema = {
    type: 'array',
    items: { type: 'string', maxLength: 3 },
    maxItems: 2,
  };
  assert.equal(validateValue(schema, ['a', 'ab']).valid, true);
  assert.deepEqual(validateValue(schema, ['a', 'b', 'c']).errors, [
    '$: array has more than maxItems 2 items',
  ]);
  assert.deepEqual(validateValue(schema, ['abcd']).errors, [
    '$[0]: string is longer than maxLength 3',
  ]);
  assert.deepEqual(validateSchema(schema), []);
  assert.equal(
    validateSchema({ type: 'array', maxItems: -1 }).some((error) => error.includes('maxItems')),
    true,
  );
});

test('additionalProperties、oneOf、not 与字符串约束参与校验', () => {
  const schema: JsonSchema = {
    type: 'object',
    properties: { name: { type: 'string', minLength: 2, pattern: '^[a-z]+$' } },
    additionalProperties: false,
  };
  assert.equal(validateValue(schema, { name: 'abc' }).valid, true);
  assert.deepEqual(validateValue(schema, { name: 'A' }).errors, [
    '$.name: string is shorter than minLength 2',
    '$.name: string does not match pattern',
  ]);
  assert.deepEqual(validateValue(schema, { name: 'abc', extra: 1 }).errors, [
    '$.extra: additional property is not allowed',
  ]);

  const choice: JsonSchema = {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
    not: { const: 'no' },
  };
  assert.equal(validateValue(choice, 'yes').valid, true);
  assert.deepEqual(validateValue(choice, 'no').errors, ['$: value must not match schema in not']);
  assert.deepEqual(validateValue(choice, null).errors, [
    '$: value must match exactly one schema in oneOf',
  ]);
});
