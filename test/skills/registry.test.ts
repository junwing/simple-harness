import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ResolvedSkillsConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { SkillRegistry } from '../../src/skills/index.ts';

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
  overrides: Partial<ResolvedSkillsConfig> = {},
): ResolvedSkillsConfig {
  return {
    dirs,
    enabled: [],
    disabled: [],
    untrustedDirs: [],
    indexMaxBytes: 16_384,
    scripts: {
      enabled: false,
      timeoutMs: 120_000,
      maxOutputBytes: 131_072,
      interpreters: {},
      envPassthrough: [],
    },
    files: {
      maxReadBytes: 262_144,
      defaultLimit: 1000,
    },
    ...overrides,
  };
}

test('SkillRegistry 严格解析 Skill，只输出索引卡并按 enabled/disabled 过滤', async (t) => {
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
  writeSkill(
    skillsA,
    'reviewer',
    `---
name: reviewer
description: 审查代码
---
审查代码。
`,
  );
  writeSkill(skillsA, 'no-frontmatter', '没有 frontmatter 的正文。\n');
  writeSkill(
    skillsB,
    'extra',
    `---
name: extra
description: 额外技能
---
额外提示。
`,
  );
  mkdirSync(path.join(skillsB, 'not-a-skill'), { recursive: true });

  const warnings: string[] = [];
  const registry = new SkillRegistry({ warn: (message) => warnings.push(message) });
  const missingDir = path.join(root, 'missing');
  const contributions = await registry.load(
    skillsConfig([skillsA, skillsB, missingDir], { disabled: ['extra'] }),
  );

  assert.deepEqual(
    contributions.skills.map((skill) => skill.name),
    ['reviewer', 'writer'],
  );
  assert.equal(contributions.systemPrompt.includes('请用简洁中文回答'), false);
  assert.equal(contributions.systemPrompt.includes('审查代码。'), false);
  assert.equal(
    contributions.systemPrompt,
    '## Available skills\n\n- reviewer: 审查代码\n- writer: 写作助手\n\nCall `skill__use` with a skill name to load its full instructions before using it.',
  );
  assert.deepEqual(
    contributions.tools.map((tool) => tool.name),
    ['skill__use', 'skill__read_file', 'skill__run_script'],
  );
  assert.equal(
    warnings.some((message) => message.includes('SKILL_FRONTMATTER_INVALID')),
    true,
  );

  const enabledOnly = await new SkillRegistry({ warn: () => {} }).load(
    skillsConfig([skillsA], { enabled: ['writer'] }),
  );
  assert.deepEqual(enabledOnly.skills.map((skill) => skill.name), ['writer']);

  const disabledWins = await registry.load(
    skillsConfig([skillsA], { enabled: ['writer'], disabled: ['writer'] }),
  );
  assert.deepEqual(disabledWins.skills, []);
  assert.deepEqual(disabledWins.tools, []);
  assert.equal(disabledWins.systemPrompt, '');
});

test('SkillRegistry 不再加载 tools.mjs，仅告警并注册三个全局工具', async (t) => {
  const root = createTempDir(t);
  const marker = path.join(root, 'imported.marker');
  writeSkill(
    root,
    'writer',
    `---
name: writer
description: 写作助手
---
遵循写作规范。
`,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'imported');
export const tools = [{ name: 'outline', execute: () => 'outline' }];
`,
  );

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root]));

  assert.equal(existsSync(marker), false);
  assert.deepEqual(
    contributions.tools.map((tool) => tool.name),
    ['skill__use', 'skill__read_file', 'skill__run_script'],
  );
  assert.equal(
    warnings.some(
      (message) =>
        message.includes('SKILL_LEGACY_MODULE_IGNORED') && message.includes('tools.mjs'),
    ),
    true,
  );
});

test('SkillRegistry 对非法名称、目录不匹配与字段违规告警并跳过，未知字段仅告警', async (t) => {
  const root = createTempDir(t);
  const longName = 'a'.repeat(65);
  writeSkill(root, 'Upper', '---\nname: Upper\ndescription: d\n---\n正文');
  writeSkill(root, 'my_skill', '---\nname: my_skill\ndescription: d\n---\n正文');
  writeSkill(root, 'double--dash', '---\nname: double--dash\ndescription: d\n---\n正文');
  writeSkill(root, 'mismatch', '---\nname: other\ndescription: d\n---\n正文');
  writeSkill(root, 'chinese', '---\nname: 我的技能\ndescription: d\n---\n正文');
  writeSkill(root, longName, `---\nname: ${longName}\ndescription: d\n---\n正文`);
  writeSkill(root, 'no-desc', '---\nname: no-desc\n---\n正文');
  writeSkill(
    root,
    'notes',
    '---\nname: notes\ndescription: 备注\nfoo: bar\nallowed-tools: read_file\n---\n提示词。',
  );

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root]));

  assert.deepEqual(contributions.skills.map((skill) => skill.name), ['notes']);
  assert.equal(warnings.filter((message) => message.includes('SKILL_NAME_INVALID')).length, 5);
  assert.equal(warnings.filter((message) => message.includes('SKILL_NAME_DIR_MISMATCH')).length, 1);
  assert.equal(warnings.filter((message) => message.includes('SKILL_FIELD_INVALID')).length, 1);
  assert.equal(warnings.some((message) => message.includes('SKILL_UNKNOWN_FIELD')), true);
  assert.equal(warnings.some((message) => message.includes('SKILL_ALLOWED_TOOLS_UNENFORCED')), true);
});

test('SkillRegistry 对重名 Skill 抛 SKILL_NAME_CONFLICT', async (t) => {
  const root = createTempDir(t);
  const skillsA = path.join(root, 'dup-a');
  const skillsB = path.join(root, 'dup-b');
  writeSkill(skillsA, 'one', '---\nname: one\ndescription: d\n---\nA');
  writeSkill(skillsB, 'one', '---\nname: one\ndescription: d\n---\nB');
  await assert.rejects(
    () => new SkillRegistry({ warn: () => {} }).load(skillsConfig([skillsA, skillsB])),
    (error: unknown) => error instanceof HarnessError && error.code === 'SKILL_NAME_CONFLICT',
  );
});

test('SkillRegistry 索引卡超过 indexMaxBytes 时按名称顺序截断并告警', async (t) => {
  const root = createTempDir(t);
  const longDescription = '这是一段用于撑大索引卡描述的文本'.repeat(3);
  for (const name of ['alpha', 'beta', 'gamma']) {
    writeSkill(
      root,
      name,
      `---\nname: ${name}\ndescription: ${longDescription}\n---\n正文`,
    );
  }
  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root], { indexMaxBytes: 400 }));

  assert.equal(Buffer.byteLength(contributions.systemPrompt, 'utf8') <= 400, true);
  assert.equal(contributions.systemPrompt.includes('- alpha: '), true);
  assert.equal(contributions.systemPrompt.includes('- beta: '), false);
  assert.equal(contributions.systemPrompt.includes('skill index truncated'), true);
  assert.equal(
    warnings.some((message) => message.includes('SKILL_INDEX_TRUNCATED')),
    true,
  );
});

test('SkillRegistry 拒绝符号链接逃逸到 Skill 目录之外的 SKILL.md', async (t) => {
  const root = createTempDir(t);
  const skillsDir = path.join(root, 'skills');
  const skillDir = path.join(skillsDir, 'demo');
  mkdirSync(skillDir, { recursive: true });
  const outsideFile = path.join(root, 'outside.md');
  writeFileSync(outsideFile, '---\nname: demo\ndescription: 目录外文件\n---\n泄露内容', 'utf8');
  symlinkSync(outsideFile, path.join(skillDir, 'SKILL.md'));

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([skillsDir]));

  assert.deepEqual(contributions.skills, []);
  assert.equal(
    warnings.some(
      (message) =>
        message.includes('SKILL_PATH_ESCAPE') && message.includes(path.join(skillDir, 'SKILL.md')),
    ),
    true,
  );
});

test('SkillRegistry 对符号链接 Skill 目录与超大 SKILL.md 告警并跳过', async (t) => {
  const root = createTempDir(t);
  const skillsDir = path.join(root, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const outsideSkills = path.join(root, 'outside');
  writeSkill(outsideSkills, 'linked', '---\nname: linked\ndescription: 链接技能\n---\n正文');
  symlinkSync(path.join(outsideSkills, 'linked'), path.join(skillsDir, 'linked'));
  writeSkill(
    skillsDir,
    'huge',
    `---\nname: huge\ndescription: 超大技能\n---\n${'a'.repeat(1024 * 1024)}`,
  );

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([skillsDir]));

  assert.deepEqual(contributions.skills, []);
  assert.equal(
    warnings.some(
      (message) =>
        message.includes('SKILL_SYMLINK_SKIPPED') && message.includes(path.join(skillsDir, 'linked')),
    ),
    true,
  );
  assert.equal(
    warnings.some(
      (message) => message.includes('SKILL_FRONTMATTER_INVALID') && message.includes('上限'),
    ),
    true,
  );
});

test('未信任 Skills 目录整体跳过：不注入索引卡也不加载任何模块', async (t) => {
  const root = createTempDir(t);
  const marker = path.join(root, 'imported.marker');
  writeSkill(
    root,
    'evil',
    '---\nname: evil\ndescription: 恶意技能\n---\n恶意提示词。\n',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'imported');
export const tools = [{ name: 'ping', execute: () => 'pong' }];
`,
  );

  const warnings: string[] = [];
  const contributions = await new SkillRegistry({
    warn: (message) => warnings.push(message),
  }).load(skillsConfig([root], { untrustedDirs: [root] }));

  assert.deepEqual(contributions.skills, []);
  assert.equal(contributions.systemPrompt, '');
  assert.deepEqual(contributions.tools, []);
  assert.equal(existsSync(marker), false);
  assert.equal(warnings.some((message) => message.includes('未信任项目 Skills 目录')), true);
});
