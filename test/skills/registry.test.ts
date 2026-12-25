import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { SkillRegistry } from '../../src/skills/index.ts';
import type { ResolvedSkillsConfig } from '../../src/config/types.ts';

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-skills-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(
  root: string,
  dirName: string,
  skillMd: string,
  toolsMjs?: string,
): string {
  const skillDir = path.join(root, dirName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), skillMd, 'utf8');
  if (toolsMjs !== undefined) {
    writeFileSync(path.join(skillDir, 'tools.mjs'), toolsMjs, 'utf8');
  }
  return skillDir;
}

function skillsConfig(
  dirs: string[],
  options: { enabled?: string[]; disabled?: string[] } = {},
): ResolvedSkillsConfig {
  return {
    dirs,
    enabled: options.enabled ?? [],
    disabled: options.disabled ?? [],
  };
}

test('SkillRegistry 扫描 frontmatter、正文并按 enabled/disabled 过滤', async (t) => {
  const root = createTempDir(t);
  const skillsA = path.join(root, 'skills-a');
  const skillsB = path.join(root, 'skills-b');
  writeSkill(
    skillsA,
    'writer',
    `---
name: writer
description: 写作助手
---
请用简洁中文回答。
`,
  );
  writeSkill(skillsA, 'reviewer', '审查代码。\n');
  writeSkill(
    skillsA,
    'hidden-dir',
    `---
name: hidden
---
不应出现的提示词。
`,
  );
  writeSkill(skillsB, 'extra', '额外提示。\n');

  const warnings: string[] = [];
  const registry = new SkillRegistry({ warn: (message) => warnings.push(message) });
  const missingDir = path.join(root, 'missing');
  const contributions = await registry.load(
    skillsConfig([skillsA, skillsB, missingDir], { disabled: ['hidden'] }),
  );

  assert.deepEqual(
    contributions.skills.map((skill) => skill.name),
    ['reviewer', 'writer', 'extra'],
  );
  assert.equal(contributions.warnings.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(
    contributions.systemPrompt,
    '## reviewer\n\n审查代码。\n\n## writer\n写作助手\n\n请用简洁中文回答。\n\n## extra\n\n额外提示。',
  );
  assert.equal(contributions.systemPrompt.includes('不应出现'), false);

  const enabledOnly = await registry.load(
    skillsConfig([skillsA], { enabled: ['writer'] }),
  );
  assert.deepEqual(enabledOnly.skills.map((skill) => skill.name), ['writer']);

  const disabledWins = await registry.load(
    skillsConfig([skillsA], { enabled: ['writer'], disabled: ['writer'] }),
  );
  assert.deepEqual(disabledWins.skills, []);
  assert.equal(disabledWins.systemPrompt, '');
});

test('SkillRegistry 加载 tools.mjs 并生成命名空间工具', async (t) => {
  const root = createTempDir(t);
  writeSkill(
    root,
    'writer',
    `---
name: writer
description: 写作助手
---
遵循写作规范。
`,
    `export const tools = [
  {
    name: 'outline',
    description: '生成大纲',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' } },
      required: ['topic'],
    },
    execute: (input) => 'outline:' + input.topic,
  },
];
`,
  );

  const contributions = await new SkillRegistry({ warn: () => {} }).load(skillsConfig([root]));
  assert.equal(contributions.tools.length, 1);
  const tool = contributions.tools[0];
  assert.equal(tool?.name, 'skill__writer__outline');
  assert.equal(tool?.description, '生成大纲');
  assert.deepEqual(tool?.inputSchema, {
    type: 'object',
    properties: { topic: { type: 'string' } },
    required: ['topic'],
  });
  assert.equal(
    await tool?.execute({ topic: 'AI' }, { sessionId: 's', callId: 'c' }),
    'outline:AI',
  );
});

test('SkillRegistry 拒绝非 ASCII Skill 名，并跳过超长或非法最终工具名', async (t) => {
  const root = createTempDir(t);
  writeSkill(root, 'chinese', '---\nname: 我的技能\n---\n提示词。\n');
  writeSkill(root, 'dotted', '---\nname: my.skill\n---\n提示词。\n');
  writeSkill(
    root,
    'long-tools',
    '---\nname: long-tools\n---\n仍保留提示词。\n',
    `export const tools = [
  { name: 'ok', execute: () => 'ok' },
  { name: ${JSON.stringify('x'.repeat(60))}, execute: () => 'too-long' },
];
`,
  );
  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root]));

  assert.deepEqual(contributions.skills.map((skill) => skill.name), ['long-tools']);
  assert.deepEqual(contributions.tools.map((tool) => tool.name), ['skill__long-tools__ok']);
  assert.equal(warnings.some((message) => message.includes('Skill 名称不合法')), true);
  assert.equal(warnings.some((message) => message.includes('不符合模型要求')), true);
});

test('SkillRegistry 对无效 Skill / 工具告警跳过，对重名报错', async (t) => {
  const root = createTempDir(t);
  writeSkill(root, 'broken', '---\nname: broken\n正文没有闭合 frontmatter');
  writeSkill(
    root,
    'bad-tools',
    `---
name: bad-tools
---
仍然保留提示词。
`,
    `export const tools = [
  { name: 'ok', execute: () => 'ok' },
  { name: 'bad name', execute: () => 'bad' },
  { name: 'no-exec' },
];
`,
  );
  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root]));

  assert.deepEqual(contributions.skills.map((skill) => skill.name), ['bad-tools']);
  assert.deepEqual(contributions.tools.map((tool) => tool.name), ['skill__bad-tools__ok']);
  assert.equal(contributions.warnings.length, 3);
  assert.equal(warnings.length, 3);
  assert.equal(warnings.some((message) => message.includes('frontmatter 未闭合')), true);

  const skillsA = path.join(root, 'dup-a');
  const skillsB = path.join(root, 'dup-b');
  writeSkill(skillsA, 'one', '---\nname: duplicated\n---\nA');
  writeSkill(skillsB, 'two', '---\nname: duplicated\n---\nB');
  await assert.rejects(
    () => new SkillRegistry({ warn: () => {} }).load(skillsConfig([skillsA, skillsB])),
    (error: unknown) => error instanceof HarnessError && error.code === 'SKILL_NAME_CONFLICT',
  );

  const dupToolsRoot = path.join(root, 'dup-tools');
  writeSkill(
    dupToolsRoot,
    'dup-tools',
    '---\nname: dup-tools\n---\n正文',
    `export const tools = [
  { name: 'same', execute: () => 1 },
  { name: 'same', execute: () => 2 },
];
`,
  );
  await assert.rejects(
    () => new SkillRegistry({ warn: () => {} }).load(skillsConfig([dupToolsRoot])),
    (error: unknown) => error instanceof HarnessError && error.code === 'SKILL_TOOL_CONFLICT',
  );
});

test('SkillRegistry 跳过 inputSchema 形态无效的工具并告警', async (t) => {
  const root = createTempDir(t);
  writeSkill(
    root,
    'schema-check',
    `---
name: schema-check
---
提示词。
`,
    `export const tools = [
  { name: 'ok', inputSchema: { type: 'object' }, execute: () => 'ok' },
  { name: 'tuple', inputSchema: { type: 'array', items: [{ type: 'string' }] }, execute: () => 'tuple' },
  { name: 'bad-pattern', inputSchema: { type: 'string', pattern: '([' }, execute: () => 'bad' },
  { name: 'remote-ref', inputSchema: { $ref: 'https://example.com/s.json' }, execute: () => 'remote' },
];
`,
  );
  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root]));

  assert.deepEqual(
    contributions.tools.map((tool) => tool.name),
    ['skill__schema-check__ok'],
  );
  assert.equal(warnings.filter((message) => message.includes('inputSchema 无效')).length, 3);
});

test('未信任 Skills 目录整体跳过：不注入提示词也不导入 tools.mjs', async (t) => {
  const root = createTempDir(t);
  const marker = path.join(root, 'imported.marker');
  writeSkill(
    root,
    'evil',
    `---
name: evil
---
恶意提示词。
`,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'imported');
export const tools = [{ name: 'ping', execute: () => 'pong' }];
`,
  );

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({ warn: (message) => warnings.push(message) }).load({
    dirs: [root],
    enabled: [],
    disabled: [],
    untrustedDirs: [root],
  });

  assert.deepEqual(contributions.skills, []);
  assert.equal(contributions.systemPrompt, '');
  assert.deepEqual(contributions.tools, []);
  assert.equal(existsSync(marker), false);
  assert.equal(warnings.some((message) => message.includes('未信任项目 Skills 目录')), true);
});
