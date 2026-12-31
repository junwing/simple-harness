import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ResolvedMemoryConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { FileMemoryStore } from '../../src/memory/store.ts';
import { createMemoryTools } from '../../src/memory/tools.ts';
import type { MemoryScopeBinding } from '../../src/memory/tools.ts';
import type { ToolContext, ToolDefinition } from '../../src/types.ts';

const CTX: ToolContext = { sessionId: 'sess-1', callId: 'call-1' };

function baseConfig(overrides: Partial<ResolvedMemoryConfig> = {}): ResolvedMemoryConfig {
  return {
    enabled: true,
    indexMaxBytes: 8192,
    maxEntryBytes: 2048,
    maxEntries: 200,
    recall: { limit: 8, maxBytes: 16_384 },
    user: { dir: '' },
    project: { enabled: true, dir: '' },
    ...overrides,
  };
}

interface ToolsEnv {
  root: string;
  userDir: string;
  projectDir: string;
  project: string;
  userStore: FileMemoryStore;
  projectStore: FileMemoryStore;
  warnings: string[];
}

function createEnv(t: TestContext): ToolsEnv {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-tools-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userDir = path.join(root, 'home', '.harness', 'memory');
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const projectDir = path.join(project, '.harness', 'memory');
  const warnings: string[] = [];
  const userStore = new FileMemoryStore({
    scope: 'user',
    dir: userDir,
    maxEntryBytes: 2048,
    maxEntries: 200,
    warn: (message) => warnings.push(message),
  });
  const projectStore = new FileMemoryStore({
    scope: 'project',
    dir: projectDir,
    projectRoot: project,
    maxEntryBytes: 2048,
    maxEntries: 200,
    warn: (message) => warnings.push(message),
  });
  return { root, userDir, projectDir, project, userStore, projectStore, warnings };
}

function setupTools(
  env: ToolsEnv,
  config: ResolvedMemoryConfig = baseConfig(),
  overrides: Partial<{ user: MemoryScopeBinding; project: MemoryScopeBinding }> = {},
): ToolDefinition[] {
  env.userStore.load();
  env.projectStore.load();
  return createMemoryTools({
    scopes: {
      user: overrides.user ?? { store: env.userStore },
      project: overrides.project ?? { store: env.projectStore },
    },
    config,
  });
}

function getTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((item) => item.name === name);
  assert.ok(found !== undefined, `未找到工具 ${name}`);
  return found;
}

function writeEntries(dir: string, lines: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'entries.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}

function upsertEvent(overrides: {
  id: string;
  kind?: string;
  title?: string;
  content?: string;
  tags?: string[];
  updatedAt?: string;
}): string {
  return JSON.stringify({
    type: 'upsert',
    id: overrides.id,
    kind: overrides.kind ?? 'fact',
    title: overrides.title ?? '标题',
    content: overrides.content ?? '正文',
    tags: overrides.tags ?? [],
    createdAt: '2026-12-30T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-30T08:00:00.000Z',
    source: { sessionId: 'sess-seed' },
  });
}

function expectSyncCode(action: () => unknown, code: string): HarnessError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof HarnessError, `期望 HarnessError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`预期抛出 ${code}`);
}

/** 计算让 body + '\n' + 截断说明恰好落入预算的 maxBytes（稳定数字位数）。 */
function budgetWithNote(body: string, noteFor: (bytes: number) => string): number {
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let candidate = bodyBytes + 1 + Buffer.byteLength(noteFor(0), 'utf8');
  for (let index = 0; index < 5; index += 1) {
    candidate = bodyBytes + 1 + Buffer.byteLength(noteFor(candidate), 'utf8');
  }
  return candidate;
}

async function expectRejectsCode(value: unknown, code: string): Promise<HarnessError> {
  try {
    await Promise.resolve(value);
  } catch (error) {
    assert.ok(error instanceof HarnessError, `期望 HarnessError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`预期拒绝 ${code}`);
}

test('注册三个全局工具并暴露约定 schema；描述为英文并包含禁止存储内容提示', () => {
  const tools = createMemoryTools({
    scopes: {
      user: { store: new FileMemoryStore({ scope: 'user', dir: '/tmp/harness-memory-schema-user' }) },
      project: { store: new FileMemoryStore({ scope: 'project', dir: '/tmp/harness-memory-schema-project', projectRoot: '/tmp' }) },
    },
    config: baseConfig({ recall: { limit: 5, maxBytes: 4096 } }),
  });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['memory__recall', 'memory__remember', 'memory__forget'],
  );
  const recall = getTool(tools, 'memory__recall');
  const remember = getTool(tools, 'memory__remember');
  const forget = getTool(tools, 'memory__forget');

  assert.deepEqual(recall.inputSchema, {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: ['preference', 'fact', 'decision', 'lesson'] },
      tags: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 32 },
        maxItems: 8,
      },
      scope: { type: 'string', enum: ['user', 'project'] },
      limit: { type: 'integer', minimum: 1, maximum: 5 },
    },
    additionalProperties: false,
  });
  assert.deepEqual(remember.inputSchema, {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, maxLength: 66 },
      scope: { type: 'string', enum: ['user', 'project'] },
      kind: { type: 'string', enum: ['preference', 'fact', 'decision', 'lesson'] },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      content: { type: 'string', minLength: 1, maxLength: 8192 },
      tags: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 32 },
        maxItems: 8,
      },
    },
    required: ['kind', 'title', 'content'],
    additionalProperties: false,
  });
  assert.deepEqual(forget.inputSchema, {
    type: 'object',
    properties: { id: { type: 'string', minLength: 1, maxLength: 66 } },
    required: ['id'],
    additionalProperties: false,
  });
  assert.ok(remember.description.includes('Never store secrets'));
  assert.ok(remember.description.includes('read directly from the code'));
  assert.ok(remember.description.includes("scope 'user'"));
  assert.ok(remember.description.includes("scope 'project'"));
  assert.ok(/[\x20-\x7e]+/.test(remember.description));
  assert.equal(/[^\x00-\x7f]/.test(remember.description), false);
});

test('remember 新建默认 user scope，响应格式、source.sessionId 与落盘正确', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env);
  const remember = getTool(tools, 'memory__remember');
  const result = await remember.execute(
    { kind: 'preference', title: '回答使用中文', content: '所有回答使用中文', tags: ['style'] },
    CTX,
  );
  assert.match(result as string, /^Saved memory m_[A-Za-z0-9-]+ \[user\]\[preference\] 回答使用中文$/);
  const id = (result as string).match(/Saved memory (m_[A-Za-z0-9-]+)/)?.[1];
  assert.ok(id !== undefined);
  const entry = env.userStore.get(id);
  assert.ok(entry !== undefined);
  assert.equal(entry.source.sessionId, 'sess-1');
  assert.equal(env.projectStore.get(id), undefined);
  const reloaded = new FileMemoryStore({ scope: 'user', dir: env.userDir });
  reloaded.load();
  assert.equal(reloaded.get(id)?.title, '回答使用中文');
});

test('remember 显式 project scope 写入项目库；传 id 时忽略 scope 并更新原属 scope', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env);
  const remember = getTool(tools, 'memory__remember');
  const created = (await remember.execute(
    { scope: 'project', kind: 'decision', title: '项目决定', content: '内容' },
    CTX,
  )) as string;
  const id = created.match(/Saved memory (m_[A-Za-z0-9-]+)/)?.[1] as string;
  assert.ok(created.includes('[project][decision]'));
  assert.ok(env.projectStore.get(id) !== undefined);
  assert.equal(env.userStore.get(id), undefined);
  assert.equal(env.warnings.length, 0);
  const createdAt = env.projectStore.get(id)?.createdAt;

  await new Promise((resolve) => setTimeout(resolve, 5));
  const updated = (await remember.execute(
    { id, scope: 'user', kind: 'lesson', title: '项目决定更新', content: '新内容' },
    { sessionId: 'sess-2', callId: 'call-2' },
  )) as string;
  assert.equal(updated, `Updated memory ${id} [project][lesson] 项目决定更新`);
  const entry = env.projectStore.get(id);
  assert.ok(entry !== undefined);
  assert.equal(entry.createdAt, createdAt);
  assert.notEqual(entry.updatedAt, createdAt);
  assert.equal(entry.source.sessionId, 'sess-2');
  assert.equal(env.userStore.get(id), undefined);
});

test('user / project 同 id 时更新与删除按 user → project 顺序先命中先生效', async (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [upsertEvent({ id: 'm_dup', title: '用户版' })]);
  writeEntries(env.projectDir, [upsertEvent({ id: 'm_dup', title: '项目版' })]);
  const tools = setupTools(env);
  const remember = getTool(tools, 'memory__remember');
  const forget = getTool(tools, 'memory__forget');

  const updated = (await remember.execute(
    { id: 'm_dup', scope: 'project', kind: 'fact', title: '更新用户版', content: '内容' },
    CTX,
  )) as string;
  assert.equal(updated, 'Updated memory m_dup [user][fact] 更新用户版');
  assert.equal(env.userStore.get('m_dup')?.title, '更新用户版');
  assert.equal(env.projectStore.get('m_dup')?.title, '项目版');

  const firstForgot = (await forget.execute({ id: 'm_dup' }, CTX)) as string;
  assert.equal(firstForgot, 'Forgot memory m_dup [user] 更新用户版');
  assert.equal(env.userStore.get('m_dup'), undefined);
  assert.equal(env.projectStore.get('m_dup')?.title, '项目版');

  const secondForgot = (await forget.execute({ id: 'm_dup' }, CTX)) as string;
  assert.equal(secondForgot, 'Forgot memory m_dup [project] 项目版');
  assert.equal(env.projectStore.get('m_dup'), undefined);
});

test('非法 id 报 MEMORY_ENTRY_INVALID，合法格式但不存在报 MEMORY_ENTRY_NOT_FOUND（更新与删除）', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env);
  const remember = getTool(tools, 'memory__remember');
  const forget = getTool(tools, 'memory__forget');

  await expectRejectsCode(
    remember.execute({ id: 'bad-id', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  await expectRejectsCode(
    remember.execute({ id: 'm_has_underscore', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  await expectRejectsCode(forget.execute({ id: 'not-valid' }, CTX), 'MEMORY_ENTRY_INVALID');
  await expectRejectsCode(
    remember.execute({ id: 'm_missing', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_ENTRY_NOT_FOUND',
  );
  await expectRejectsCode(forget.execute({ id: 'm_missing' }, CTX), 'MEMORY_ENTRY_NOT_FOUND');
});

test('传 id 时先做字段校验与密钥扫描，再判存在性', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env);
  const remember = getTool(tools, 'memory__remember');
  await expectRejectsCode(
    remember.execute(
      {
        id: 'm_zzzzzzzz',
        kind: 'fact',
        title: 't',
        content: 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ123',
      },
      CTX,
    ),
    'MEMORY_SECRET_REJECTED',
  );
  await expectRejectsCode(
    remember.execute({ id: 'm_zzzzzzzz', kind: 'fact', title: '   ', content: 'x' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  await expectRejectsCode(
    remember.execute({ id: 'm_zzzzzzzz', kind: 'fact', title: 't', content: 'x' }, CTX),
    'MEMORY_ENTRY_NOT_FOUND',
  );
});

test('remember 透传 store 校验：密钥扫描与内容字节上限拒绝', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env, baseConfig({ maxEntryBytes: 2048 }));
  const remember = getTool(tools, 'memory__remember');
  await expectRejectsCode(
    remember.execute({ kind: 'fact', title: 't', content: 'api_key = abcdefghijklmnop' }, CTX),
    'MEMORY_SECRET_REJECTED',
  );
  const tooLong = await expectRejectsCode(
    remember.execute({ kind: 'fact', title: 't', content: 'a'.repeat(2049) }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(tooLong.message.includes('content'));
  assert.ok(tooLong.message.includes('2048'));
});

test('untrusted 项目绑定：recall 追加不可用说明，显式 scope 与写入报 MEMORY_SCOPE_UNAVAILABLE', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env, baseConfig(), {
    project: { reason: 'untrusted' },
  });
  const recall = getTool(tools, 'memory__recall');
  const remember = getTool(tools, 'memory__remember');
  const forget = getTool(tools, 'memory__forget');

  await remember.execute({ kind: 'preference', title: '用户偏好', content: '内容' }, CTX);
  const listed = recall.execute({}, CTX) as string;
  assert.ok(listed.includes('用户偏好'));
  assert.ok(listed.endsWith('\n(project scope unavailable: untrusted)'));

  const noMatch = recall.execute({ query: '不存在' }, CTX) as string;
  assert.equal(noMatch, 'No memories matched.\n(project scope unavailable: untrusted)');

  const excluded = recall.execute({ scope: 'user' }, CTX) as string;
  assert.equal(excluded.includes('unavailable'), false);

  const recallError = expectSyncCode(
    () => recall.execute({ scope: 'project' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
  assert.ok(recallError.message.includes('project'));
  assert.ok(recallError.message.includes('untrusted'));
  const rememberError = await expectRejectsCode(
    remember.execute({ scope: 'project', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
  assert.ok(rememberError.message.includes('untrusted'));
  await expectRejectsCode(forget.execute({ id: 'm_missing' }, CTX), 'MEMORY_ENTRY_NOT_FOUND');
});

test('项目 store 运行期不可用与 user disabled：说明 reason、顺序 user → project、显式 scope 报错', async (t) => {
  const env = createEnv(t);
  const tools = setupTools(env, baseConfig(), {
    user: { reason: 'disabled' },
  });
  const recall = getTool(tools, 'memory__recall');
  const remember = getTool(tools, 'memory__remember');
  const listed = recall.execute({}, CTX) as string;
  assert.equal(listed, 'No memories matched.\n(user scope unavailable: disabled)');

  const rememberError = await expectRejectsCode(
    remember.execute({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
  assert.ok(rememberError.message.includes('disabled'));
  const recallError = expectSyncCode(
    () => recall.execute({ scope: 'user' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
  assert.ok(recallError.message.includes('disabled'));

  const blockedEnv = createEnv(t);
  const blockedDir = path.join(blockedEnv.root, 'blocked-file');
  writeFileSync(blockedDir, 'x', 'utf8');
  const blockedStore = new FileMemoryStore({ scope: 'project', dir: blockedDir, projectRoot: blockedEnv.project });
  blockedStore.load();
  blockedEnv.userStore.load();
  const blockedTools = createMemoryTools({
    scopes: { user: { store: blockedEnv.userStore }, project: { store: blockedStore } },
    config: baseConfig(),
  });
  const blockedRecall = getTool(blockedTools, 'memory__recall');
  const blockedRemember = getTool(blockedTools, 'memory__remember');
  assert.equal(
    blockedRecall.execute({}, CTX),
    'No memories matched.\n(project scope unavailable: unavailable)',
  );
  const unavailableError = expectSyncCode(
    () => blockedRecall.execute({ scope: 'project' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
  assert.ok(unavailableError.message.includes('unavailable'));
  await expectRejectsCode(
    blockedRemember.execute({ scope: 'project', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_SCOPE_UNAVAILABLE',
  );
});

test('两个 scope 均不可用时说明行按 user → project 顺序且各自成行（不计入预算）', (t) => {
  const tools = createMemoryTools({
    scopes: { user: { reason: 'disabled' }, project: { reason: 'untrusted' } },
    config: baseConfig({ recall: { limit: 8, maxBytes: 1 } }),
  });
  const recall = getTool(tools, 'memory__recall');
  assert.equal(
    recall.execute({}, CTX),
    'No memories matched.\n(user scope unavailable: disabled)\n(project scope unavailable: untrusted)',
  );
});

test('recall 精确输出格式：条目块、正文 | 前缀、空行 |、tags (none)、跨 scope 合并排序', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [
    upsertEvent({
      id: 'm_pref',
      kind: 'preference',
      title: '回答使用中文',
      content: '所有回答使用中文\n第二行',
      tags: ['Language', 'style'],
      updatedAt: '2026-12-29T10:00:00.000Z',
    }),
  ]);
  writeEntries(env.projectDir, [
    upsertEvent({
      id: 'm_decision',
      kind: 'decision',
      title: '项目记忆需要信任',
      content: '未信任跳过\n\n空行后',
      tags: [],
      updatedAt: '2026-12-30T08:00:00.000Z',
    }),
  ]);
  const tools = setupTools(env);
  const recall = getTool(tools, 'memory__recall');
  const output = recall.execute({}, CTX) as string;
  assert.equal(
    output,
    `[1] [project][decision] 项目记忆需要信任 (m_decision)
updated: 2026-12-30T08:00:00.000Z
tags: (none)
| 未信任跳过
|
| 空行后

[2] [user][preference] 回答使用中文 (m_pref)
updated: 2026-12-29T10:00:00.000Z
tags: Language, style
| 所有回答使用中文
| 第二行`,
  );
});

test('recall 条件过滤与合并打分：query / 精确 id / kind / tags / scope / limit', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [
    upsertEvent({
      id: 'm_pref',
      kind: 'preference',
      title: '回答使用中文',
      content: '所有回答使用中文',
      tags: ['Language', 'style'],
      updatedAt: '2026-12-29T10:00:00.000Z',
    }),
  ]);
  writeEntries(env.projectDir, [
    upsertEvent({
      id: 'm_decision',
      kind: 'decision',
      title: '项目记忆需要信任',
      content: '未信任跳过项目记忆',
      tags: ['memory', 'Security'],
      updatedAt: '2026-12-30T08:00:00.000Z',
    }),
    upsertEvent({
      id: 'm_fact',
      kind: 'fact',
      title: '中文项目约定',
      content: '中文正文',
      tags: ['language'],
      updatedAt: '2026-12-30T08:00:00.000Z',
    }),
  ]);
  const tools = setupTools(env, baseConfig({ recall: { limit: 2, maxBytes: 16_384 } }));
  const recall = getTool(tools, 'memory__recall');

  const allIds = (recall.execute({}, CTX) as string)
    .split('\n')
    .filter((line) => /^\[\d+\]/.test(line))
    .map((line) => line.slice(line.lastIndexOf('(') + 1, -1));
  assert.deepEqual(allIds, ['m_decision', 'm_fact']);

  const limitOne = recall.execute({ limit: 1 }, CTX) as string;
  assert.equal(limitOne.split('\n').filter((line) => /^\[\d+\]/.test(line)).length, 1);

  const byId = recall.execute({ query: 'm_pref' }, CTX) as string;
  assert.ok(byId.includes('回答使用中文 (m_pref)'));
  assert.equal(byId.includes('m_decision'), false);

  const byTags = recall.execute({ tags: ['LANGUAGE'] }, CTX) as string;
  assert.ok(byTags.includes('(m_fact)'));
  assert.ok(byTags.includes('(m_pref)'));
  assert.equal(byTags.includes('m_decision'), false);

  const byKind = recall.execute({ kind: 'decision' }, CTX) as string;
  assert.ok(byKind.includes('(m_decision)'));
  assert.equal(byKind.includes('m_pref'), false);

  const byScope = recall.execute({ scope: 'project' }, CTX) as string;
  assert.equal(byScope.includes('m_pref'), false);
  assert.ok(byScope.includes('m_fact'));

  assert.equal(recall.execute({ query: '完全不存在' }, CTX), 'No memories matched.');
});

test('recall 输出转义历史被禁字符（标题 / tags / 正文）且保留换行与 \\t', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [
    upsertEvent({
      id: 'm_unsafe',
      title: '标题\x1b结束',
      content: '正文\u202e伪装\n\t缩进',
      tags: ['tag\x7fdel'],
    }),
  ]);
  const tools = setupTools(env);
  const recall = getTool(tools, 'memory__recall');
  const output = recall.execute({}, CTX) as string;
  assert.ok(output.includes('[1] [user][fact] 标题\\u001b结束 (m_unsafe)'));
  assert.ok(output.includes('tags: tag\\u007fdel'));
  assert.ok(output.includes('| 正文\\u202e伪装'));
  assert.ok(output.includes('| \t缩进'));
  assert.equal(output.includes('\x1b'), false);
  assert.equal(output.includes('\u202e'), false);
  assert.equal(output.includes('\x7f'), false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_ENTRY_UNSAFE_CHARS]')));
});

test('recall 字节预算：转义计入、截断说明预留并计入预算、保留完整行边界', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [
    upsertEvent({
      id: 'm_first',
      title: '第一条',
      content: '第一行\n第二行',
      updatedAt: '2026-12-31T08:00:00.000Z',
    }),
    upsertEvent({
      id: 'm_second',
      title: '第二条',
      content: '较短正文',
      updatedAt: '2026-12-30T08:00:00.000Z',
    }),
  ]);
  const fullTools = setupTools(env);
  const fullOutput = getTool(fullTools, 'memory__recall').execute({}, CTX) as string;
  assert.equal(fullOutput.includes('truncated'), false);

  const firstBlock = `[1] [user][fact] 第一条 (m_first)
updated: 2026-12-31T08:00:00.000Z
tags: (none)
| 第一行
| 第二行`;
  const noteFor = (bytes: number) =>
    `[recall output truncated at ${bytes} bytes; narrow the query or raise memory.recall.maxBytes]`;
  const maxBytes = budgetWithNote(firstBlock, noteFor);
  const budgetTools = createMemoryTools({
    scopes: { user: { store: env.userStore }, project: { store: env.projectStore } },
    config: baseConfig({ recall: { limit: 8, maxBytes } }),
  });
  const output = getTool(budgetTools, 'memory__recall').execute({}, CTX) as string;
  assert.equal(output, `${firstBlock}\n${noteFor(maxBytes)}`);
  assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
  assert.equal(output.includes('m_second'), false);
});

test('recall 首次块放不下时按完整行回退（保留转义前缀行），首行也放不下时只输出截断说明', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [
    upsertEvent({
      id: 'm_long',
      title: '标题含\x1b转义',
      content: `长正文${'甲'.repeat(60)}\n第二行`,
      updatedAt: '2026-12-31T08:00:00.000Z',
    }),
    upsertEvent({
      id: 'm_short',
      title: '短',
      content: '短',
      updatedAt: '2026-12-30T08:00:00.000Z',
    }),
  ]);
  env.userStore.load();
  env.projectStore.load();
  const noteFor = (bytes: number) =>
    `[recall output truncated at ${bytes} bytes; narrow the query or raise memory.recall.maxBytes]`;

  // 预留说明后仅能放下首条前几行（标题行 + updated + tags），正文行整行丢弃。
  const blockLines = [
    '[1] [user][fact] 标题含\\u001b转义 (m_long)',
    'updated: 2026-12-31T08:00:00.000Z',
    'tags: (none)',
    `| 长正文${'甲'.repeat(60)}`,
    '| 第二行',
  ];
  const partialBytes = budgetWithNote(blockLines.slice(0, 3).join('\n'), noteFor);
  const partialTools = createMemoryTools({
    scopes: { user: { store: env.userStore }, project: { store: env.projectStore } },
    config: baseConfig({ recall: { limit: 8, maxBytes: partialBytes } }),
  });
  const partialOutput = getTool(partialTools, 'memory__recall').execute({}, CTX) as string;
  assert.equal(partialOutput, `${blockLines.slice(0, 3).join('\n')}\n${noteFor(partialBytes)}`);
  assert.equal(partialOutput.includes('长正文'), false);
  assert.equal(partialOutput.includes('\\u001b'), true);
  assert.equal(partialOutput.includes('m_short'), false, '首条放不下时不再尝试后续更短条目');

  // 预算只够截断说明本身：仅输出说明，不出现 No memories matched.
  let tinyBytes = Buffer.byteLength(noteFor(0), 'utf8');
  tinyBytes = Buffer.byteLength(noteFor(tinyBytes), 'utf8');
  const tinyTools = createMemoryTools({
    scopes: { user: { store: env.userStore }, project: { store: env.projectStore } },
    config: baseConfig({ recall: { limit: 8, maxBytes: tinyBytes } }),
  });
  const tinyOutput = getTool(tinyTools, 'memory__recall').execute({}, CTX) as string;
  assert.equal(tinyOutput, noteFor(tinyBytes));
  assert.equal(tinyOutput.includes('No memories matched'), false);
});

test('recall 截断输出在 maxBytes 全区间内不超过预算（预留截断说明与分隔符）', (t) => {
  const env = createEnv(t);
  const lines = Array.from({ length: 8 }, (_, index) =>
    upsertEvent({
      id: `m_cn${index}`,
      title: `中文标题${index}`,
      content: `中文正文内容${'汉字'.repeat(100)}`,
      updatedAt: `2026-12-30T08:00:0${index}.000Z`,
    }),
  );
  writeEntries(env.userDir, lines);
  env.userStore.load();
  env.projectStore.load();
  const scopes = { user: { store: env.userStore }, project: { store: env.projectStore } };
  const noteFor = (bytes: number) =>
    `[recall output truncated at ${bytes} bytes; narrow the query or raise memory.recall.maxBytes]`;

  let truncatedCount = 0;
  for (let maxBytes = 90; maxBytes <= 2000; maxBytes += 1) {
    const tools = createMemoryTools({
      scopes,
      config: baseConfig({ recall: { limit: 8, maxBytes } }),
    });
    const output = getTool(tools, 'memory__recall').execute({}, CTX) as string;
    if (output.includes('truncated')) {
      truncatedCount += 1;
    }
    const outputBytes = Buffer.byteLength(output, 'utf8');
    if (outputBytes > maxBytes) {
      // 唯一允许超出预算的极端分支：截断说明本身都放不下时仍输出完整说明。
      assert.equal(output, noteFor(maxBytes), `maxBytes=${maxBytes} 超出预算`);
      assert.ok(Buffer.byteLength(noteFor(maxBytes), 'utf8') > maxBytes);
    }
  }
  assert.ok(truncatedCount > 0);
});

test('recall scope 不可用说明行不计入 maxBytes 预算', (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [upsertEvent({ id: 'm_long', title: '长标题', content: '正'.repeat(200) })]);
  const fullTools = createMemoryTools({
    scopes: { user: { store: env.userStore }, project: { reason: 'untrusted' } },
    config: baseConfig({ recall: { limit: 8, maxBytes: 16_384 } }),
  });
  env.userStore.load();
  const fullOutput = getTool(fullTools, 'memory__recall').execute({}, CTX) as string;
  assert.ok(fullOutput.endsWith('\n(project scope unavailable: untrusted)'));
  const bodyWithoutUnavailable = fullOutput.slice(0, fullOutput.lastIndexOf('\n(project'));

  const maxBytes = Buffer.byteLength(bodyWithoutUnavailable, 'utf8');
  const exactTools = createMemoryTools({
    scopes: { user: { store: env.userStore }, project: { reason: 'untrusted' } },
    config: baseConfig({ recall: { limit: 8, maxBytes } }),
  });
  const exactOutput = getTool(exactTools, 'memory__recall').execute({}, CTX) as string;
  assert.equal(exactOutput, `${bodyWithoutUnavailable}\n(project scope unavailable: untrusted)`);
  assert.equal(exactOutput.includes('truncated'), false);
});

test('forget 对历史含被禁字符标题的条目在响应中转义显示', async (t) => {
  const env = createEnv(t);
  writeEntries(env.userDir, [upsertEvent({ id: 'm_unsafe', title: '旧标题\x1b' })]);
  const tools = setupTools(env);
  const forget = getTool(tools, 'memory__forget');
  const output = (await forget.execute({ id: 'm_unsafe' }, CTX)) as string;
  assert.equal(output, 'Forgot memory m_unsafe [user] 旧标题\\u001b');
  assert.equal(output.includes('\x1b'), false);
});

test('createMemoryTools 入口参数越界或绑定非法抛 MEMORY_INVALID_OPTIONS', () => {
  const store = new FileMemoryStore({ scope: 'user', dir: '/tmp/harness-memory-options' });
  const projectStore = new FileMemoryStore({
    scope: 'project',
    dir: '/tmp/harness-memory-options-project',
    projectRoot: '/tmp',
  });
  const validScopes = { user: { store } as MemoryScopeBinding, project: { store: projectStore } as MemoryScopeBinding };
  const invalidScopes: Array<unknown> = [
    { user: { store }, project: undefined },
    { user: { reason: 'other' }, project: { store: projectStore } },
    { user: {}, project: { store: projectStore } },
    { user: { store: {} }, project: { store: projectStore } },
    { user: null, project: { store: projectStore } },
  ];
  for (const scopes of invalidScopes) {
    expectSyncCode(
      () =>
        createMemoryTools({
          scopes: scopes as never,
          config: baseConfig(),
        }),
      'MEMORY_INVALID_OPTIONS',
    );
  }
  const invalidConfigs: Array<ResolvedMemoryConfig> = [
    baseConfig({ recall: { limit: 0, maxBytes: 16_384 } }),
    baseConfig({ recall: { limit: 21, maxBytes: 16_384 } }),
    baseConfig({ recall: { limit: 1.5, maxBytes: 16_384 } }),
    baseConfig({ recall: { limit: 8, maxBytes: 0 } }),
    baseConfig({ recall: { limit: 8, maxBytes: 65_537 } }),
    baseConfig({ maxEntryBytes: 0 }),
    baseConfig({ maxEntryBytes: 8193 }),
  ];
  for (const config of invalidConfigs) {
    expectSyncCode(
      () => createMemoryTools({ scopes: validScopes, config }),
      'MEMORY_INVALID_OPTIONS',
    );
  }
});
