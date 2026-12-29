import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseSkillMarkdown } from '../../src/skills/parse.ts';

function wrap(frontmatter: string, body = '正文内容。\n'): string {
  return `---\n${frontmatter.trim()}\n---\n${body}`;
}

test('parseSkillMarkdown 解析全部官方字段并保留正文', () => {
  const content = wrap(
    `name: demo-skill
description: 演示技能，用于测试解析
license: MIT
compatibility: 需要 Node.js 24
metadata:
  author: tester
  version: "1.0"
allowed-tools: read_file write_file`,
    '\n  第一行\n第二行\n',
  );
  const result = parseSkillMarkdown(content, 'demo-skill');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.skill.metadata, {
    name: 'demo-skill',
    description: '演示技能，用于测试解析',
    license: 'MIT',
    compatibility: '需要 Node.js 24',
    metadata: { author: 'tester', version: '1.0' },
    allowedToolsRaw: 'read_file write_file',
    allowedTools: ['read_file', 'write_file'],
  });
  assert.equal(result.skill.body, '第一行\n第二行');
  assert.equal(
    result.warnings.some((warning) => warning.code === 'SKILL_ALLOWED_TOOLS_UNENFORCED'),
    true,
  );
});

test('parseSkillMarkdown 未知字段仅告警并继续加载', () => {
  const result = parseSkillMarkdown(
    wrap(`name: demo\ndescription: 演示\nfuture-field: value`),
    'demo',
  );
  assert.equal(result.ok, true);
  assert.equal(
    result.warnings.some(
      (warning) => warning.code === 'SKILL_UNKNOWN_FIELD' && warning.message.includes('future-field'),
    ),
    true,
  );
});

test('parseSkillMarkdown 拒绝缺失或非法 frontmatter', () => {
  const cases: Array<[string, string]> = [
    ['无 frontmatter', '普通正文\n'],
    ['未闭合', '---\nname: demo\ndescription: 演示\n'],
    ['空 frontmatter', '---\n---\n正文\n'],
    ['YAML 失败', '---\nname: [unclosed\n---\n正文\n'],
    ['非对象', '---\n- a\n- b\n---\n正文\n'],
  ];
  for (const [label, content] of cases) {
    const result = parseSkillMarkdown(content, 'demo');
    assert.equal(result.ok, false, label);
    if (result.ok) continue;
    assert.equal(result.errors[0]?.code, 'SKILL_FRONTMATTER_INVALID', label);
  }
});

test('parseSkillMarkdown 严格校验 name：格式、长度与父目录名', () => {
  const invalidNames = [
    '',
    'Upper',
    'my_skill',
    'my.skill',
    '-leading',
    'trailing-',
    'double--dash',
    'a'.repeat(65),
    '我的技能',
  ];
  for (const name of invalidNames) {
    const result = parseSkillMarkdown(
      wrap(`name: ${JSON.stringify(name)}\ndescription: 演示`),
      'demo',
    );
    assert.equal(result.ok, false, name);
    if (result.ok) continue;
    assert.equal(result.errors[0]?.code, 'SKILL_NAME_INVALID', name);
  }

  const missing = parseSkillMarkdown(wrap('description: 演示'), 'demo');
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.errors[0]?.code, 'SKILL_NAME_INVALID');
  }

  const mismatch = parseSkillMarkdown(
    wrap('name: other-name\ndescription: 演示'),
    'demo',
  );
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.errors[0]?.code, 'SKILL_NAME_DIR_MISMATCH');
  }
});

test('parseSkillMarkdown 校验 description 与可选字段类型/长度', () => {
  const cases: Array<[string, string, string]> = [
    ['缺少 description', 'name: demo', 'SKILL_FIELD_INVALID'],
    ['description 为空', 'name: demo\ndescription: "   "', 'SKILL_FIELD_INVALID'],
    [
      'description 超长',
      `name: demo\ndescription: ${'x'.repeat(1025)}`,
      'SKILL_FIELD_INVALID',
    ],
    ['license 非字符串', 'name: demo\ndescription: d\nlicense: 123', 'SKILL_FIELD_INVALID'],
    ['compatibility 为空', 'name: demo\ndescription: d\ncompatibility: ""', 'SKILL_FIELD_INVALID'],
    [
      'compatibility 超长',
      `name: demo\ndescription: d\ncompatibility: ${'x'.repeat(501)}`,
      'SKILL_FIELD_INVALID',
    ],
    [
      'metadata 非字符串值',
      'name: demo\ndescription: d\nmetadata:\n  count: 1',
      'SKILL_FIELD_INVALID',
    ],
    ['metadata 非对象', 'name: demo\ndescription: d\nmetadata: abc', 'SKILL_FIELD_INVALID'],
    [
      'allowed-tools 非字符串',
      'name: demo\ndescription: d\nallowed-tools: 1',
      'SKILL_FIELD_INVALID',
    ],
  ];
  for (const [label, frontmatter, code] of cases) {
    const result = parseSkillMarkdown(wrap(frontmatter), 'demo');
    assert.equal(result.ok, false, label);
    if (result.ok) continue;
    assert.equal(result.errors[0]?.code, code, label);
  }
});
