import { strict as assert } from 'node:assert';
import fs, {
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { FileMemoryStore, inspectMemoryDir, selectMemoryEntries } from '../../src/memory/store.ts';
import {
  MAX_MEMORY_STORE_BYTES,
  MAX_MEMORY_STORE_READ_BYTES,
  MEMORY_FORBIDDEN_CHARS,
  isValidIsoTimestamp,
  sanitizeForOutput,
} from '../../src/memory/types.ts';
import type { MemoryEntry } from '../../src/memory/types.ts';
import { memoryPathCases } from '../fixtures/memory-path-cases.ts';

interface StoreEnv {
  root: string;
  home: string;
  project: string;
  dir: string;
  warnings: string[];
}

function createEnv(t: TestContext, kind: 'user' | 'project' = 'user'): StoreEnv {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-store-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const dir =
    kind === 'user' ? path.join(home, '.harness', 'memory') : path.join(project, '.harness', 'memory');
  const warnings: string[] = [];
  return { root, home, project, dir, warnings };
}

function createStore(
  env: StoreEnv,
  overrides: Partial<ConstructorParameters<typeof FileMemoryStore>[0]> = {},
): FileMemoryStore {
  return new FileMemoryStore({
    scope: 'user',
    dir: env.dir,
    maxEntryBytes: 2048,
    maxEntries: 200,
    warn: (message) => env.warnings.push(message),
    ...overrides,
  });
}

const CTX = { sessionId: 'sess-1' };

function upsertLine(overrides: {
  id?: string;
  kind?: string;
  title?: string;
  content?: string;
  tags?: unknown;
  createdAt?: string;
  updatedAt?: string;
  source?: unknown;
}): string {
  const event: Record<string, unknown> = {
    type: 'upsert',
    id: overrides.id ?? 'm_aaaa',
    kind: overrides.kind ?? 'fact',
    title: overrides.title ?? '标题',
    content: overrides.content ?? '正文',
    tags: 'tags' in overrides ? overrides.tags : [],
    createdAt: overrides.createdAt ?? '2026-12-30T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-30T08:00:00.000Z',
    source: overrides.source ?? { sessionId: 'sess-1' },
  };
  return JSON.stringify(event);
}

function deleteLine(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'delete',
    id,
    updatedAt: '2026-12-30T08:05:00.000Z',
    source: { sessionId: 'sess-1' },
    ...extra,
  });
}

function writeMemoryFile(dir: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'entries.jsonl');
  writeFileSync(file, content, 'utf8');
  return file;
}

function createFileWithSize(file: string, size: number, prefix: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, 'w', 0o600);
  try {
    writeFileSync(fd, prefix, 'utf8');
    ftruncateSync(fd, size);
  } finally {
    closeSync(fd);
  }
}

function expectErrorCode(action: () => unknown): HarnessError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof HarnessError, `期望 HarnessError，实际为 ${String(error)}`);
    return error;
  }
  assert.fail('预期抛出 HarnessError');
}

async function expectRejectsCode(promise: Promise<unknown>, code: string): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HarnessError, `期望 HarnessError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`预期拒绝 ${code}`);
}

test('回放：完整 upsert / delete、同 id 覆盖保留 createdAt、delete 不校验 createdAt', (t) => {
  const env = createEnv(t);
  const file = writeMemoryFile(
    env.dir,
    [
      upsertLine({
        id: 'm_one',
        title: '标题一',
        content: '正文一',
        createdAt: '2026-12-30T08:00:00.000Z',
        updatedAt: '2026-12-30T08:00:00.000Z',
      }),
      upsertLine({
        id: 'm_one',
        title: '标题一更新',
        content: '正文一更新',
        createdAt: '2026-12-31T01:00:00.000Z',
        updatedAt: '2026-12-31T02:00:00.000Z',
        source: { sessionId: '' },
      }),
      upsertLine({ id: 'm_two', title: '标题二', content: '正文二' }),
      deleteLine('m_two'),
      deleteLine('m_missing'),
    ].join('\n') + '\n',
  );
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.deepEqual(
    store.listActive().map((entry) => entry.id),
    ['m_one'],
  );
  const entry = store.get('m_one');
  assert.ok(entry !== undefined);
  assert.equal(entry.createdAt, '2026-12-30T08:00:00.000Z');
  assert.equal(entry.updatedAt, '2026-12-31T02:00:00.000Z');
  assert.equal(entry.title, '标题一更新');
  assert.equal(entry.content, '正文一更新');
  assert.equal(entry.source.sessionId, '');
  assert.equal(entry.scope, 'user');
  assert.equal(env.warnings.length, 0);
  assert.ok(existsSync(file));
});

test('回放：坏 JSON、未知类型、字段非法行告警跳过，其余条目正常加载', (t) => {
  const env = createEnv(t);
  writeMemoryFile(
    env.dir,
    [
      'not json',
      JSON.stringify({ type: 'update', id: 'm_x', updatedAt: '2026-12-30T08:00:00.000Z', source: { sessionId: 's' } }),
      upsertLine({ id: 'bad id' }),
      upsertLine({ id: 'm_kind', kind: 'unknown' }),
      upsertLine({ id: 'm_title', title: '   ' }),
      upsertLine({ id: 'm_tagsnull', tags: null }),
      upsertLine({ id: 'm_ts', createdAt: '2026' }),
      upsertLine({ id: 'm_source', source: { sessionId: 1 } }),
      upsertLine({ id: 'm_content', content: '   ' }),
      upsertLine({ id: 'm_ok', title: '正常', content: '内容' }),
    ].join('\n') + '\n',
  );
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.deepEqual(
    store.listActive().map((entry) => entry.id),
    ['m_ok'],
  );
  const skipped = env.warnings.filter((line) => line.startsWith('[MEMORY_ENTRY_SKIPPED]'));
  assert.equal(skipped.length, 9);
  assert.ok(skipped[0]?.includes('entries.jsonl:1'));
  assert.ok(skipped.some((line) => line.includes(':6') && line.includes('tags')));
});

test('回放：末尾无换行完整行正常加载，下次追加先补换行；末尾半截行忽略后追加仍补换行', (t) => {
  const env = createEnv(t);
  const first = upsertLine({ id: 'm_one', title: '第一条' });
  writeMemoryFile(env.dir, first);
  const store = createStore(env);
  store.load();
  assert.equal(store.get('m_one')?.title, '第一条');
  assert.equal(env.warnings.length, 0);

  const created = store.remember(
    { kind: 'fact', title: '第二条', content: '内容' },
    CTX,
  );
  return created.then((entry) => {
    const text = readFileSync(path.join(env.dir, 'entries.jsonl'), 'utf8');
    assert.ok(text.startsWith(`${first}\n{"type":"upsert"`));
    assert.ok(text.endsWith('\n'));
    const reloaded = createStore(env);
    reloaded.load();
    assert.deepEqual(
      reloaded.listActive().map((item) => item.id).sort(),
      [entry.id, 'm_one'].sort(),
    );
  });
});

test('回放：末尾半截行忽略，下一次追加先补 \\n 且旧条目与新条目都能恢复', async (t) => {
  const env = createEnv(t);
  const first = upsertLine({ id: 'm_one', title: '第一条' });
  writeMemoryFile(env.dir, `${first}\n{"type":"upsert","id":"m_broken"`);
  const store = createStore(env);
  store.load();
  assert.equal(store.get('m_one')?.title, '第一条');
  assert.ok(
    env.warnings.some((line) => line.startsWith('[MEMORY_ENTRY_SKIPPED]') && line.includes(':2')),
  );
  const entry = await store.remember({ kind: 'fact', title: '新条目', content: '内容' }, CTX);
  const reloaded = createStore(env);
  reloaded.load();
  assert.deepEqual(
    reloaded.listActive().map((item) => item.id).sort(),
    [entry.id, 'm_one'].sort(),
  );
  assert.ok(
    env.warnings.some((line) => line.startsWith('[MEMORY_ENTRY_SKIPPED]') && line.includes(':2')),
  );
});

test('回放：按 trim 后值判定长度并载入 trim 后的值、tags 去重保序，不修改磁盘行', (t) => {
  const env = createEnv(t);
  const title = 'a'.repeat(120);
  const line = upsertLine({
    id: 'm_trim',
    title: `  ${title}  `,
    content: '  正文  ',
    tags: [' tag1 ', 'tag1', '  标签2  '],
  });
  const file = writeMemoryFile(env.dir, `${line}\n`);
  const store = createStore(env);
  store.load();
  const entry = store.get('m_trim');
  assert.ok(entry !== undefined);
  assert.equal(entry.title, title);
  assert.equal(entry.content, '正文');
  assert.deepEqual(entry.tags, ['tag1', '标签2']);
  assert.equal(readFileSync(file, 'utf8'), `${line}\n`);
});

test('回放：含被禁控制字符的多行历史文件每次加载只汇总告警一条且保留条目', (t) => {
  const env = createEnv(t);
  writeMemoryFile(
    env.dir,
    [
      upsertLine({ id: 'm_one', title: '含\x1b转义', content: '正文\u202e行' }),
      upsertLine({ id: 'm_two', title: '正常', content: '含\x7f DEL' }),
      upsertLine({ id: 'm_three', title: '正常', content: '正常' }),
      upsertLine({ id: 'm_four', title: '含\u202e双向', content: '正文' }),
    ].join('\n') + '\n',
  );
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.equal(store.listActive().length, 4);
  const unsafe = env.warnings.filter((line) => line.startsWith('[MEMORY_ENTRY_UNSAFE_CHARS]'));
  assert.equal(unsafe.length, 1);
  assert.equal(
    unsafe[0],
    `[MEMORY_ENTRY_UNSAFE_CHARS] ${path.join(realpathSync(env.dir), 'entries.jsonl')}: 3 行含被禁控制字符，输出时转义显示（首行第 1 行）`,
  );
  assert.equal(sanitizeForOutput(store.get('m_one')?.title ?? ''), '含\\u001b转义');
  const updated = store.remember(
    { id: 'm_one', kind: 'fact', title: '已修复', content: '正文' },
    CTX,
  );
  return updated.then((entry) => {
    assert.equal(entry.id, 'm_one');
    assert.equal(entry.createdAt, '2026-12-30T08:00:00.000Z');
  });
});

test('回放：调小 maxEntryBytes 后历史超限条目仍正常加载、查询与按当前上限更新', async (t) => {
  const env = createEnv(t);
  writeMemoryFile(env.dir, `${upsertLine({ id: 'm_big', content: '长'.repeat(100) })}\n`);
  const store = createStore(env, { maxEntryBytes: 10 });
  store.load();
  assert.equal(store.available, true);
  assert.ok(store.get('m_big') !== undefined);
  assert.equal(store.recall({ query: '长' }).length, 1);
  const error = await expectRejectsCode(
    store.remember({ id: 'm_big', kind: 'fact', title: '标题', content: '长'.repeat(100) }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(error.message.includes('content'));
  const updated = await store.remember(
    { id: 'm_big', kind: 'fact', title: '标题', content: '短' },
    CTX,
  );
  assert.equal(updated.content, '短');
});

test('首次写入创建目录与文件并设置权限，新建生成 m_ 前缀 id', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.equal(existsSync(env.dir), false);
  const entry = await store.remember({ kind: 'fact', title: '标题', content: '正文' }, CTX);
  assert.ok(entry.id.startsWith('m_'));
  assert.equal(entry.scope, 'user');
  assert.equal(entry.source.sessionId, 'sess-1');
  assert.equal(isValidIsoTimestamp(entry.createdAt), true);
  assert.equal(entry.createdAt, entry.updatedAt);
  if (process.platform !== 'win32') {
    assert.equal(statSync(env.dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(env.dir, 'entries.jsonl')).mode & 0o777, 0o600);
  }
});

test('更新保留 createdAt 并刷新 updatedAt / source；传非法 id 报 MEMORY_ENTRY_INVALID', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const entry = await store.remember({ kind: 'fact', title: '旧标题', content: '旧正文' }, CTX);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const updated = await store.remember(
    { id: entry.id, kind: 'lesson', title: '新标题', content: '新正文', tags: ['x'] },
    { sessionId: 'sess-2' },
  );
  assert.equal(updated.createdAt, entry.createdAt);
  assert.notEqual(updated.updatedAt, entry.updatedAt);
  assert.equal(updated.kind, 'lesson');
  assert.equal(updated.title, '新标题');
  assert.deepEqual(updated.tags, ['x']);
  assert.equal(updated.source.sessionId, 'sess-2');

  await expectRejectsCode(
    store.remember({ id: 'bad-id', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  await expectRejectsCode(
    store.remember({ id: '', kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  await expectRejectsCode(store.forget('not-valid', CTX), 'MEMORY_ENTRY_INVALID');
  assert.equal(store.listActive().length, 1);
});

test('达到 maxEntries 拒绝新建但允许更新与删除；maxEntries 调小后存量仍可查 / 更新 / 删除', async (t) => {
  const env = createEnv(t);
  writeMemoryFile(
    env.dir,
    [
      upsertLine({ id: 'm_1', title: 't1' }),
      upsertLine({ id: 'm_2', title: 't2' }),
    ].join('\n') + '\n',
  );
  const store = createStore(env, { maxEntries: 1 });
  store.load();
  const error = await expectRejectsCode(
    store.remember({ kind: 'fact', title: '新条目', content: 'c' }, CTX),
    'MEMORY_LIMIT_REACHED',
  );
  assert.ok(error.message.includes('memory__forget'));
  const updated = await store.remember(
    { id: 'm_1', kind: 'fact', title: 't1-updated', content: 'c' },
    CTX,
  );
  assert.equal(updated.title, 't1-updated');
  const deleted = await store.forget('m_2', CTX);
  assert.equal(deleted.id, 'm_2');
  assert.deepEqual(
    store.listActive().map((entry) => entry.id),
    ['m_1'],
  );
});

test('字段校验：字节上限、码点长度、trim 存储、标签去重', async (t) => {
  const env = createEnv(t);
  const store = createStore(env, { maxEntryBytes: 6 });
  store.load();

  const exact = await store.remember(
    { kind: 'fact', title: '  hi  ', content: '  汉字  ', tags: [' a ', 'b', 'a'] },
    CTX,
  );
  assert.equal(exact.title, 'hi');
  assert.equal(exact.content, '汉字');
  assert.deepEqual(exact.tags, ['a', 'b']);

  const tooLong = await expectRejectsCode(
    store.remember({ kind: 'fact', title: 't', content: '汉字a' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(tooLong.message.includes('content'));

  const multiline = await store.remember(
    { kind: 'fact', title: 't2', content: '  a\n\tb  ' },
    CTX,
  );
  assert.equal(multiline.content, 'a\n\tb');

  const emojiTitle = '😀'.repeat(120);
  const titleOk = await store.remember(
    { kind: 'fact', title: emojiTitle, content: '短' },
    CTX,
  );
  assert.equal(titleOk.title, emojiTitle);
  const titleTooLong = await expectRejectsCode(
    store.remember({ kind: 'fact', title: `${emojiTitle}😀`, content: '短' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(titleTooLong.message.includes('title'));

  const tagTooLong = await expectRejectsCode(
    store.remember(
      { kind: 'fact', title: 't3', content: '短', tags: ['😀'.repeat(33)] },
      CTX,
    ),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(tagTooLong.message.includes('tags'));

  const tagOk = await store.remember(
    { kind: 'fact', title: 't4', content: '短', tags: ['😀'.repeat(32)] },
    CTX,
  );
  assert.equal(tagOk.tags.length, 1);

  const blankTitle = await expectRejectsCode(
    store.remember({ kind: 'fact', title: '   ', content: '短' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(blankTitle.message.includes('title'));
  const blankContent = await expectRejectsCode(
    store.remember({ kind: 'fact', title: 't', content: '\n\t ' }, CTX),
    'MEMORY_ENTRY_INVALID',
  );
  assert.ok(blankContent.message.includes('content'));
});

test('写入拒绝 MEMORY_FORBIDDEN_CHARS：错误信息带字段名与首个违规码点且不回显正文', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const cases: Array<{ field: 'title' | 'content' | 'tags'; value: string; codePoint: string }> = [
    { field: 'title', value: '秘密内容\x1b更多', codePoint: 'U+001B' },
    { field: 'title', value: 'a\x7fb', codePoint: 'U+007F' },
    { field: 'title', value: 'a\x85b', codePoint: 'U+0085' },
    { field: 'title', value: 'a\u202eb', codePoint: 'U+202E' },
    { field: 'content', value: 'abc\x1bdef', codePoint: 'U+001B' },
    { field: 'content', value: 'abc\rdef', codePoint: 'U+000D' },
    { field: 'content', value: 'abc\u202edef', codePoint: 'U+202E' },
    { field: 'tags', value: 'x\x1by', codePoint: 'U+001B' },
    { field: 'tags', value: 'x\u200by', codePoint: 'U+200B' },
  ];
  for (const item of cases) {
    const error = await expectRejectsCode(
      store.remember(
        {
          kind: 'fact',
          title: item.field === 'title' ? item.value : '标题',
          content: item.field === 'content' ? item.value : '正文',
          tags: item.field === 'tags' ? [item.value] : [],
        },
        CTX,
      ),
      'MEMORY_ENTRY_INVALID',
    );
    assert.ok(error.message.includes(item.field), item.codePoint);
    assert.ok(error.message.includes(item.codePoint), error.message);
    assert.equal(error.message.includes('秘密内容'), false);
    assert.equal(error.message.includes('abc'), false);
  }
  const allowed = await store.remember(
    { kind: 'fact', title: '标题', content: '第一行\n\t第二行' },
    CTX,
  );
  assert.equal(allowed.content, '第一行\n\t第二行');
  assert.equal(MEMORY_FORBIDDEN_CHARS.test('\n'), true);
  assert.equal(MEMORY_FORBIDDEN_CHARS.test('a'), false);
});

test('写入密钥扫描拒绝四条高置信度模式（按 trim 后值）', async (t) => {
  const env = createEnv(t);
  const store = createStore(env, { maxEntryBytes: 2048 });
  store.load();
  const secrets = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'key sk-abcdefghijklmnopqrstuvwx',
    'Authorization Bearer abcdefghijklmnopqrstuv===',
    'api_key = abcdefghijklmnop',
  ];
  for (const secret of secrets) {
    const error = await expectRejectsCode(
      store.remember(
        { kind: 'fact', title: '带空格', content: `  ${secret}  ` },
        CTX,
      ),
      'MEMORY_SECRET_REJECTED',
    );
    assert.ok(error.message.includes('去掉凭据'));
  }
  const ok = await store.remember(
    { kind: 'fact', title: 'token 说明', content: '不要保存 token 的明文值，只记录占位符。' },
    CTX,
  );
  assert.ok(ok.id.startsWith('m_'));
});

test('软配额 50% / 80% 告警各一次，加载时已越多档只报最高档一次', async (t) => {
  const enough = createEnv(t);
  const file = path.join(enough.dir, 'entries.jsonl');
  const prefix = `${upsertLine({ id: 'm_big', title: 'big', content: 'x' })}\n`;
  const halfThreshold = Math.ceil(MAX_MEMORY_STORE_BYTES / 2);
  const eightyThreshold = Math.ceil((MAX_MEMORY_STORE_BYTES * 4) / 5);
  createFileWithSize(file, halfThreshold, prefix);
  const halfStore = createStore(enough);
  halfStore.load();
  const nearHalf = enough.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]'));
  assert.equal(nearHalf.length, 1);
  assert.ok(nearHalf[0]?.includes(`已使用 ${halfThreshold} / ${MAX_MEMORY_STORE_BYTES} 字节`));
  await halfStore.remember({ kind: 'fact', title: '再写', content: '短' }, CTX);
  assert.equal(
    enough.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]')).length,
    1,
  );

  const above80 = createEnv(t);
  createFileWithSize(path.join(above80.dir, 'entries.jsonl'), eightyThreshold, prefix);
  const eightyStore = createStore(above80);
  eightyStore.load();
  const warnings80 = above80.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]'));
  assert.equal(warnings80.length, 1);
  assert.ok(warnings80[0]?.includes(`已使用 ${eightyThreshold} / ${MAX_MEMORY_STORE_BYTES} 字节`));
  await eightyStore.remember({ kind: 'fact', title: '再写', content: '短' }, CTX);
  assert.equal(
    above80.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]')).length,
    1,
  );

  const crossing = createEnv(t);
  createFileWithSize(path.join(crossing.dir, 'entries.jsonl'), halfThreshold - 100, prefix);
  const crossingStore = createStore(crossing);
  crossingStore.load();
  assert.equal(
    crossing.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]')).length,
    0,
  );
  await crossingStore.remember({ kind: 'fact', title: '跨过一半', content: '短短短' }, CTX);
  assert.equal(
    crossing.warnings.filter((line) => line.startsWith('[MEMORY_STORE_NEAR_LIMIT]')).length,
    1,
  );
});

test('达到 4 MiB 软配额后拒绝新建 / 更新，recall 与 forget 仍可用且 forget 不减小 fileBytes', async (t) => {
  const env = createEnv(t);
  const file = path.join(env.dir, 'entries.jsonl');
  const firstLine = upsertLine({ id: 'm_one', title: '已有', content: '正文' });
  createFileWithSize(file, MAX_MEMORY_STORE_BYTES, `${firstLine}\n`);
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.ok(store.get('m_one') !== undefined);

  const createError = await expectRejectsCode(
    store.remember({ kind: 'fact', title: '新建', content: '正文' }, CTX),
    'MEMORY_STORE_TOO_LARGE',
  );
  assert.ok(createError.message.includes('10.4.1'));
  await expectRejectsCode(
    store.remember({ id: 'm_one', kind: 'fact', title: '更新', content: '正文' }, CTX),
    'MEMORY_STORE_TOO_LARGE',
  );
  assert.equal(store.recall({ query: '已有' }).length, 1);

  const before = statSync(file).size;
  const deleted = await store.forget('m_one', CTX);
  assert.equal(deleted.id, 'm_one');
  const after = statSync(file).size;
  assert.ok(after > before, 'forget 只追加删除事件，不会减小文件体积');
  assert.equal(store.get('m_one'), undefined);
  await expectRejectsCode(
    store.remember({ kind: 'fact', title: '仍不可写', content: '正文' }, CTX),
    'MEMORY_STORE_TOO_LARGE',
  );
});

test('任何 append（含 forget）超过 32 MiB 硬上限报 MEMORY_STORE_HARD_LIMIT', async (t) => {
  const env = createEnv(t);
  const file = path.join(env.dir, 'entries.jsonl');
  const firstLine = upsertLine({ id: 'm_one', title: '已有', content: '正文' });
  createFileWithSize(file, MAX_MEMORY_STORE_READ_BYTES - 10, `${firstLine}\n`);
  const store = createStore(env);
  store.load();
  assert.equal(store.available, true);
  assert.ok(store.get('m_one') !== undefined);
  await expectRejectsCode(
    store.remember({ kind: 'fact', title: '新建', content: '正文' }, CTX),
    'MEMORY_STORE_HARD_LIMIT',
  );
  await expectRejectsCode(
    store.remember({ id: 'm_one', kind: 'fact', title: '更新', content: '正文' }, CTX),
    'MEMORY_STORE_HARD_LIMIT',
  );
  await expectRejectsCode(store.forget('m_one', CTX), 'MEMORY_STORE_HARD_LIMIT');
});

test('加载时 entries.jsonl 超过 32 MiB 告警 MEMORY_STORE_OVERSIZED 并禁用 scope', (t) => {
  const env = createEnv(t);
  const file = path.join(env.dir, 'entries.jsonl');
  const firstLine = upsertLine({ id: 'm_one', title: '已有', content: '正文' });
  createFileWithSize(file, MAX_MEMORY_STORE_READ_BYTES + 1, `${firstLine}\n`);
  const store = createStore(env);
  store.load();
  assert.equal(store.available, false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_STORE_OVERSIZED]')));
});

test('writeSync 短写时继续写完剩余字节', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const originalWrite = fs.writeSync.bind(fs);
  let calls = 0;
  mock.method(fs, 'writeSync', (fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number) => {
    calls += 1;
    const start = offset ?? 0;
    const remaining = (length ?? (buffer as Buffer).length - start);
    const step = Math.min(5, remaining);
    return originalWrite(fd, buffer, start, step);
  });
  t.after(() => mock.restoreAll());
  const entry = await store.remember({ kind: 'fact', title: '分片写入', content: '正文内容' }, CTX);
  assert.ok(calls > 1);
  const reloaded = createStore(env);
  reloaded.load();
  assert.equal(reloaded.get(entry.id)?.title, '分片写入');
});

test('writeSync 返回 0 视为 MEMORY_STORE_IO_FAILED 且内存 Map 不变、needsNewline 保持原状', async (t) => {
  const env = createEnv(t);
  writeMemoryFile(env.dir, upsertLine({ id: 'm_old', title: '旧条目' }));
  const store = createStore(env);
  store.load();
  const originalWrite = fs.writeSync.bind(fs);
  mock.method(fs, 'writeSync', () => 0);
  t.after(() => mock.restoreAll());
  await expectRejectsCode(
    store.remember({ kind: 'fact', title: '会失败', content: '正文' }, CTX),
    'MEMORY_STORE_IO_FAILED',
  );
  assert.deepEqual(
    store.listActive().map((entry) => entry.id),
    ['m_old'],
  );
  mock.restoreAll();
  const entry = await store.remember({ kind: 'fact', title: '重试成功', content: '正文' }, CTX);
  const text = readFileSync(path.join(env.dir, 'entries.jsonl'), 'utf8');
  assert.ok(text.startsWith(`${upsertLine({ id: 'm_old', title: '旧条目' })}\n{`));
  assert.ok(text.includes(entry.id));
  assert.ok(originalWrite !== undefined);
});

test('部分写入后失败：同 fd 同步 fileBytes 并置 needsNewline，下次追加先补 \\n 且回放恢复全部条目', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const first = await store.remember({ kind: 'fact', title: '旧条目', content: '正文' }, CTX);
  const originalWrite = fs.writeSync.bind(fs);
  let callCount = 0;
  mock.method(fs, 'writeSync', (fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number) => {
    callCount += 1;
    if (callCount === 1) {
      return originalWrite(fd, buffer, offset ?? 0, 5);
    }
    throw new Error('simulated disk full');
  });
  t.after(() => mock.restoreAll());
  await expectRejectsCode(
    store.remember({ kind: 'fact', title: '中断条目', content: '正文' }, CTX),
    'MEMORY_STORE_IO_FAILED',
  );
  mock.restoreAll();
  assert.deepEqual(
    store.listActive().map((entry) => entry.id),
    [first.id],
  );
  const second = await store.remember({ kind: 'fact', title: '成功后条目', content: '正文' }, CTX);
  const reloaded = createStore(env);
  reloaded.load();
  assert.deepEqual(
    reloaded.listActive().map((entry) => entry.id).sort(),
    [first.id, second.id].sort(),
  );
  assert.ok(
    env.warnings.some((line) => line.startsWith('[MEMORY_ENTRY_SKIPPED]')),
  );
  const text = readFileSync(path.join(env.dir, 'entries.jsonl'), 'utf8');
  assert.ok(/\n\{/.test(text));
  assert.ok(text.includes(second.id));
});

test('取消 signal 在写队列任务开始前生效且不写入', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    store.remember({ kind: 'fact', title: '取消', content: '正文' }, { sessionId: 's', signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(store.listActive().length, 0);
});

test('路径围栏：共享 fixture 三态判定与配置层一致', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-dir-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const pathCase of memoryPathCases()) {
    const { target, expected } = pathCase.setup(root);
    assert.deepEqual(inspectMemoryDir(target), expected, pathCase.name);
  }
});

test('首次运行时 load 得到 missing 视为空记忆，首次写入按前缀 / 尾段创建成功；user scope 无围栏', async (t) => {
  const env = createEnv(t, 'project');
  const store = createStore(env, { scope: 'project', projectRoot: env.project });
  store.load();
  assert.equal(store.available, true);
  assert.equal(existsSync(env.dir), false);
  const entry = await store.remember({ kind: 'fact', title: '项目约定', content: '内容' }, CTX);
  assert.equal(entry.scope, 'project');
  assert.ok(existsSync(path.join(env.dir, 'entries.jsonl')));

  const outsideDir = path.join(env.root, 'user-outside-project');
  const userStore = createStore(env, { scope: 'user', dir: outsideDir, projectRoot: '/nonexistent' });
  userStore.load();
  const userEntry = await userStore.remember({ kind: 'preference', title: '偏好', content: '内容' }, CTX);
  assert.equal(userEntry.scope, 'user');
  assert.ok(existsSync(path.join(outsideDir, 'entries.jsonl')));
});

test('bad 目录映射：link 告警 MEMORY_PATH_ESCAPE，fs 告警 MEMORY_SCOPE_DISABLED，加载均禁用不当作空记忆', (t) => {
  const env = createEnv(t);
  mkdirSync(env.root, { recursive: true });
  const dangling = path.join(env.root, 'dangling');
  symlinkSync(path.join(env.root, 'missing-target'), dangling);
  const linkWarnings: string[] = [];
  const linkStore = new FileMemoryStore({
    scope: 'user',
    dir: dangling,
    warn: (message) => linkWarnings.push(message),
  });
  linkStore.load();
  assert.equal(linkStore.available, false);
  assert.ok(linkWarnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));

  const fileDir = path.join(env.root, 'is-file');
  writeFileSync(fileDir, 'x', 'utf8');
  const fsWarnings: string[] = [];
  const fsStore = new FileMemoryStore({
    scope: 'user',
    dir: fileDir,
    warn: (message) => fsWarnings.push(message),
  });
  fsStore.load();
  assert.equal(fsStore.available, false);
  assert.ok(fsWarnings.some((line) => line.startsWith('[MEMORY_SCOPE_DISABLED]')));
});

test('写入阶段 bad{link} 抛 MEMORY_PATH_ESCAPE 并禁用；bad{fs} 抛 MEMORY_STORE_IO_FAILED 并禁用', async (t) => {
  const env = createEnv(t);
  const dangling = path.join(env.root, 'write-dangling');
  symlinkSync(path.join(env.root, 'no-target'), dangling);
  const linkWarnings: string[] = [];
  const linkStore = new FileMemoryStore({
    scope: 'user',
    dir: dangling,
    warn: (message) => linkWarnings.push(message),
  });
  await expectRejectsCode(
    linkStore.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_PATH_ESCAPE',
  );
  assert.equal(linkStore.available, false);
  assert.ok(linkWarnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));

  const blockFile = path.join(env.root, 'block-file');
  writeFileSync(blockFile, 'x', 'utf8');
  const fsWarnings: string[] = [];
  const fsStore = new FileMemoryStore({
    scope: 'user',
    dir: path.join(blockFile, 'memory'),
    warn: (message) => fsWarnings.push(message),
  });
  await expectRejectsCode(
    fsStore.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_STORE_IO_FAILED',
  );
  assert.equal(fsStore.available, false);
  assert.ok(fsWarnings.some((line) => line.startsWith('[MEMORY_SCOPE_DISABLED]')));
});

test('load 后目录被其他进程创建为指向外部的符号链接，project 写入仍执行严格子目录断言', async (t) => {
  const env = createEnv(t, 'project');
  const outside = path.join(env.root, 'outside-target');
  mkdirSync(outside, { recursive: true });
  const store = createStore(env, { scope: 'project', projectRoot: env.project });
  store.load();
  assert.equal(store.available, true);
  mkdirSync(path.dirname(env.dir), { recursive: true });
  symlinkSync(outside, env.dir);
  await expectRejectsCode(
    store.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_PATH_ESCAPE',
  );
  assert.equal(store.available, false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));
  assert.equal(existsSync(path.join(outside, 'entries.jsonl')), false);
});

test('project 目录逃出 projectRoot 或等于 projectRoot 自身：load 禁用，write 抛 MEMORY_PATH_ESCAPE 且不创建', async (t) => {
  const env = createEnv(t, 'project');
  const outside = path.join(env.root, 'outside-dir');
  mkdirSync(outside, { recursive: true });

  const outsideStore = createStore(env, {
    scope: 'project',
    dir: outside,
    projectRoot: env.project,
  });
  outsideStore.load();
  assert.equal(outsideStore.available, false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));

  const rootWarnings: string[] = [];
  const rootStore = new FileMemoryStore({
    scope: 'project',
    dir: env.project,
    projectRoot: env.project,
    warn: (message) => rootWarnings.push(message),
  });
  rootStore.load();
  assert.equal(rootStore.available, false);
  assert.ok(rootWarnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));
  await expectRejectsCode(
    rootStore.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_PATH_ESCAPE',
  );
  assert.equal(existsSync(path.join(env.project, 'entries.jsonl')), false);
});

test('project 祖先通过符号链接逃出或目标为符号链接指向 projectRoot 自身时禁用且不创建', async (t) => {
  const env = createEnv(t, 'project');
  const outside = path.join(env.root, 'outside-ancestor');
  mkdirSync(outside, { recursive: true });
  const href = path.join(env.project, '.external');
  symlinkSync(outside, href);
  const warningsA: string[] = [];
  const storeA = new FileMemoryStore({
    scope: 'project',
    dir: path.join(href, 'memory'),
    projectRoot: env.project,
    warn: (message) => warningsA.push(message),
  });
  storeA.load();
  assert.equal(storeA.available, false);
  await expectRejectsCode(
    storeA.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_PATH_ESCAPE',
  );
  assert.equal(existsSync(path.join(outside, 'memory')), false);

  mkdirSync(path.join(env.project, '.harness'), { recursive: true });
  const linkToRoot = path.join(env.project, '.harness', 'memory');
  symlinkSync(env.project, linkToRoot);
  const warningsB: string[] = [];
  const storeB = new FileMemoryStore({
    scope: 'project',
    dir: linkToRoot,
    projectRoot: env.project,
    warn: (message) => warningsB.push(message),
  });
  storeB.load();
  assert.equal(storeB.available, false);
  assert.ok(warningsA.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));
  assert.ok(warningsB.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));
});

test('entries.jsonl 为符号链接：load 与写入均告警 MEMORY_PATH_ESCAPE 并禁用', async (t) => {
  const env = createEnv(t);
  mkdirSync(env.dir, { recursive: true });
  const target = path.join(env.root, 'real-file.jsonl');
  writeFileSync(target, '', 'utf8');
  symlinkSync(target, path.join(env.dir, 'entries.jsonl'));

  const loadStore = createStore(env);
  loadStore.load();
  assert.equal(loadStore.available, false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));

  const writeWarnings: string[] = [];
  const writeStore = new FileMemoryStore({
    scope: 'user',
    dir: env.dir,
    warn: (message) => writeWarnings.push(message),
  });
  await expectRejectsCode(
    writeStore.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_PATH_ESCAPE',
  );
  assert.equal(writeStore.available, false);
  assert.ok(writeWarnings.some((line) => line.startsWith('[MEMORY_PATH_ESCAPE]')));
  assert.equal(readFileSync(target, 'utf8'), '');
});

test('load 阶段其他 I/O 失败告警 MEMORY_SCOPE_DISABLED 并禁用；写入阶段抛 MEMORY_STORE_IO_FAILED', async (t) => {
  const env = createEnv(t);
  mkdirSync(env.dir, { recursive: true });
  const originalOpen = fs.openSync.bind(fs);
  mock.method(fs, 'openSync', () => {
    const error = new Error('permission denied') as NodeJS.ErrnoException;
    error.code = 'EACCES';
    throw error;
  });
  t.after(() => mock.restoreAll());
  const loadStore = createStore(env);
  loadStore.load();
  assert.equal(loadStore.available, false);
  assert.ok(env.warnings.some((line) => line.startsWith('[MEMORY_SCOPE_DISABLED]')));
  mock.restoreAll();

  mock.method(fs, 'openSync', () => {
    const error = new Error('permission denied') as NodeJS.ErrnoException;
    error.code = 'EACCES';
    throw error;
  });
  const writeWarnings: string[] = [];
  const writeStore = new FileMemoryStore({
    scope: 'user',
    dir: env.dir,
    warn: (message) => writeWarnings.push(message),
  });
  await expectRejectsCode(
    writeStore.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
    'MEMORY_STORE_IO_FAILED',
  );
  assert.equal(writeStore.available, true);
  assert.ok(originalOpen !== undefined);
});

test('projectRoot 无法解析时 project scope 禁用并告警 MEMORY_SCOPE_DISABLED（不抛 MEMORY_INVALID_OPTIONS）', async (t) => {
  const env = createEnv(t, 'project');
  for (const projectRoot of [
    path.join(env.root, 'missing-project'),
    path.join(env.root, 'not-dir'),
    path.join(env.root, 'bad-link-root'),
  ]) {
    if (projectRoot.endsWith('not-dir')) {
      writeFileSync(projectRoot, 'x', 'utf8');
    } else if (projectRoot.endsWith('bad-link-root')) {
      symlinkSync(path.join(env.root, 'no-such'), projectRoot);
    }
    const warnings: string[] = [];
    const store = new FileMemoryStore({
      scope: 'project',
      dir: env.dir,
      projectRoot,
      warn: (message) => warnings.push(message),
    });
    store.load();
    assert.equal(store.available, false);
    assert.ok(warnings.some((line) => line.startsWith('[MEMORY_SCOPE_DISABLED]')));
    await expectRejectsCode(
      store.remember({ kind: 'fact', title: 't', content: 'c' }, CTX),
      'MEMORY_STORE_IO_FAILED',
    );
  }
});

test('构造入口校验：非法 scope / dir / projectRoot / 上限抛 MEMORY_INVALID_OPTIONS；相对 dir 按 cwd 解析', async (t) => {
  const env = createEnv(t);
  const cases: Array<Partial<ConstructorParameters<typeof FileMemoryStore>[0]>> = [
    { scope: 'global' as never, dir: env.dir },
    { scope: 'user', dir: '' },
    { scope: 'user', dir: '   ' },
    { scope: 'project', dir: env.dir },
    { scope: 'project', dir: env.dir, projectRoot: '' },
    { scope: 'user', dir: env.dir, maxEntryBytes: 0 },
    { scope: 'user', dir: env.dir, maxEntryBytes: 8193 },
    { scope: 'user', dir: env.dir, maxEntries: 0 },
    { scope: 'user', dir: env.dir, maxEntries: 1001 },
    { scope: 'user', dir: env.dir, maxEntryBytes: 1.5 },
  ];
  for (const options of cases) {
    const error = expectErrorCode(() => new FileMemoryStore(options as never));
    assert.equal(error.code, 'MEMORY_INVALID_OPTIONS');
  }
  const absoluteTarget = path.join(env.root, 'relative-resolved');
  const relativeDir = path.relative(process.cwd(), absoluteTarget);
  const store = new FileMemoryStore({ scope: 'user', dir: relativeDir });
  store.load();
  await store.remember({ kind: 'fact', title: '相对目录', content: '正文' }, CTX);
  assert.ok(existsSync(path.join(absoluteTarget, 'entries.jsonl')));
});

test('并发写入串行落入文件；maxEntries - 1 时并发新建只有一条成功', async (t) => {
  const env = createEnv(t);
  writeMemoryFile(
    env.dir,
    Array.from({ length: 2 }, (_, index) => upsertLine({ id: `m_fill${index}`, title: `fill-${index}` })).join('\n') + '\n',
  );
  const store = createStore(env, { maxEntries: 3 });
  store.load();
  const results = await Promise.allSettled([
    store.remember({ kind: 'fact', title: '并发一', content: 'c' }, CTX),
    store.remember({ kind: 'fact', title: '并发二', content: 'c' }, CTX),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((rejected[0] as PromiseRejectedResult).reason.code, 'MEMORY_LIMIT_REACHED');

  const secondEnv = createEnv(t);
  const secondStore = createStore(secondEnv);
  secondStore.load();
  const created = await Promise.all(
    ['一', '二', '三', '四', '五'].map((title) =>
      secondStore.remember({ kind: 'fact', title, content: 'c' }, CTX),
    ),
  );
  const reloaded = createStore(secondEnv);
  reloaded.load();
  const lines = readFileSync(path.join(secondEnv.dir, 'entries.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(lines.length, 5);
  assert.deepEqual(
    lines.map((line) => (JSON.parse(line) as MemoryEntry).title),
    ['一', '二', '三', '四', '五'],
  );
  assert.deepEqual(
    reloaded.listActive().map((entry) => entry.id).sort(),
    created.map((entry) => entry.id).sort(),
  );
});

test('并发更新与删除同一 id 按队列顺序生效', async (t) => {
  const env = createEnv(t);
  const store = createStore(env);
  store.load();
  const entry = await store.remember({ kind: 'fact', title: '初始', content: 'c' }, CTX);
  const [updateResult, forgetResult] = await Promise.allSettled([
    store.remember({ id: entry.id, kind: 'fact', title: '更新后', content: 'c' }, CTX),
    store.forget(entry.id, CTX),
  ]);
  assert.equal(updateResult.status, 'fulfilled');
  assert.equal(forgetResult.status, 'fulfilled');
  assert.equal(store.get(entry.id), undefined);
  const reloaded = createStore(env);
  reloaded.load();
  assert.equal(reloaded.get(entry.id), undefined);
});

test('recall 过滤、评分与排序：无 query / 关键词 / id 精确 / kind / tags / scope / limit', (t) => {
  const env = createEnv(t);
  writeMemoryFile(
    env.dir,
    [
      upsertLine({
        id: 'm_pref',
        kind: 'preference',
        title: '回答使用中文',
        content: '所有回答使用中文',
        tags: ['Language', 'style'],
        updatedAt: '2026-12-29T10:00:00.000Z',
      }),
      upsertLine({
        id: 'm_decision',
        kind: 'decision',
        title: '项目记忆需要信任',
        content: '未信任跳过项目记忆',
        tags: ['memory', 'Security'],
        updatedAt: '2026-12-30T08:00:00.000Z',
      }),
      upsertLine({
        id: 'm_fact',
        kind: 'fact',
        title: '中文项目约定',
        content: '中文正文',
        tags: ['language'],
        updatedAt: '2026-12-30T08:00:00.000Z',
      }),
    ].join('\n') + '\n',
  );
  const store = createStore(env);
  store.load();
  assert.deepEqual(
    selectMemoryEntries(store.listActive()).map((entry) => entry.id),
    ['m_decision', 'm_fact', 'm_pref'],
  );
  assert.deepEqual(
    store.recall({ kind: 'preference' }).map((entry) => entry.id),
    ['m_pref'],
  );
  assert.deepEqual(
    store.recall({ tags: ['LANGUAGE', ' STYLE '] }).map((entry) => entry.id),
    ['m_pref'],
  );
  assert.deepEqual(
    store.recall({ tags: ['language'] }).map((entry) => entry.id),
    ['m_fact', 'm_pref'],
  );
  assert.deepEqual(
    store.recall({ query: 'm_fact' }).map((entry) => entry.id),
    ['m_fact'],
  );
  assert.deepEqual(
    store.recall({ query: '中文' }).map((entry) => entry.id),
    ['m_fact', 'm_pref'],
  );
  assert.deepEqual(
    store.recall({ query: '   ' }).map((entry) => entry.id),
    ['m_decision', 'm_fact', 'm_pref'],
  );
  assert.deepEqual(store.recall({ query: '不存在的词' }), []);
  assert.deepEqual(store.recall({ limit: 2 }).map((entry) => entry.id), ['m_decision', 'm_fact']);
  assert.deepEqual(store.recall({ scope: 'project' }), []);
});
