import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { memoryCompactCases } from '../fixtures/memory-compact-cases.ts';
import { FileMemoryStore, parseReplayRecord } from '../../src/memory/store.ts';

interface CompactModule {
  isValidRecord: (record: unknown) => boolean;
  compactMemoryText: (text: string) => string;
}

let compactModulePromise: Promise<CompactModule> | undefined;

function loadCompactModule(): Promise<CompactModule> {
  compactModulePromise ??= import(
    new URL('../../scripts/compact-memory.mjs', import.meta.url).href
  ) as Promise<CompactModule>;
  return compactModulePromise;
}

function upsertLine(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'upsert',
    id: 'm_a',
    kind: 'fact',
    title: '标题',
    content: '正文',
    tags: [],
    createdAt: '2026-12-30T08:00:00.000Z',
    updatedAt: '2026-12-30T08:00:00.000Z',
    source: { sessionId: 'sess-1' },
    ...overrides,
  });
}

function deleteLine(id: string, updatedAt: string): string {
  return JSON.stringify({
    type: 'delete',
    id,
    updatedAt,
    source: { sessionId: 'sess-1' },
  });
}

test('压缩脚本 isValidRecord 与 store parseReplayRecord 对共享 fixture 判定一致', async () => {
  const script = await loadCompactModule();
  for (const item of memoryCompactCases()) {
    const scriptValid = script.isValidRecord(item.record);
    const replayValid = parseReplayRecord(item.record).ok;
    assert.equal(scriptValid, item.expectedValid, `${item.name}: script`);
    assert.equal(replayValid, item.expectedValid, `${item.name}: replay`);
    assert.equal(scriptValid, replayValid, `${item.name}: 两套实现判定不一致`);
  }
});

test('压缩规则：保留最后一条合法事件、保留首次 createdAt、delete 重置首次记录并丢弃坏行', async () => {
  const script = await loadCompactModule();
  const text = [
    upsertLine({ id: 'm_a', title: '旧标题', createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z' }),
    '{坏行',
    upsertLine({ id: 'm_a', title: '新标题', createdAt: '2026-12-30T09:00:00.000Z', updatedAt: '2026-12-30T09:00:00.000Z' }),
    upsertLine({ id: 'm_b', title: '删除前', createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z' }),
    deleteLine('m_b', '2026-12-30T08:30:00.000Z'),
    upsertLine({ id: 'm_b', title: '删除后新建', createdAt: '2026-12-30T10:00:00.000Z', updatedAt: '2026-12-30T10:00:00.000Z' }),
    upsertLine({ id: 'm_c', title: '将被删除', createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z' }),
    deleteLine('m_c', '2026-12-30T08:30:00.000Z'),
    upsertLine({ id: 'bad-id', title: '非法 id', createdAt: '2026-12-30T08:00:00.000Z', updatedAt: '2026-12-30T08:00:00.000Z' }),
  ].join('\n');

  const compacted = script.compactMemoryText(text);
  const records = compacted
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(records.length, 3);
  const byId = new Map(records.map((record) => [record.id as string, record]));

  const a = byId.get('m_a');
  assert.ok(a !== undefined);
  assert.equal(a.title, '新标题');
  assert.equal(a.createdAt, '2026-12-30T08:00:00.000Z');
  assert.equal(a.updatedAt, '2026-12-30T09:00:00.000Z');

  const b = byId.get('m_b');
  assert.ok(b !== undefined);
  assert.equal(b.title, '删除后新建');
  assert.equal(b.createdAt, '2026-12-30T10:00:00.000Z');

  const c = byId.get('m_c');
  assert.ok(c !== undefined);
  assert.equal(c.type, 'delete');
  assert.equal(c.updatedAt, '2026-12-30T08:30:00.000Z');
  assert.equal(byId.has('bad-id'), false);
});

test('压缩输出与原始日志回放得到相同的活动条目集合（含 9 项重复 tags 去重）', async () => {
  const script = await loadCompactModule();
  const original = [
    upsertLine({ id: 'm_a', title: '旧标题', tags: ['x', 'x'] }),
    upsertLine({
      id: 'm_a',
      title: '新标题',
      tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'a'],
      createdAt: '2026-12-30T09:00:00.000Z',
      updatedAt: '2026-12-30T09:00:00.000Z',
    }),
    upsertLine({ id: 'm_b', title: '将被删除' }),
    deleteLine('m_b', '2026-12-30T08:30:00.000Z'),
    upsertLine({ id: 'm_b', title: '删除后新建', createdAt: '2026-12-30T10:00:00.000Z', updatedAt: '2026-12-30T10:00:00.000Z' }),
  ].join('\n');

  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-compact-test-'));
  try {
    const originalDir = path.join(root, 'original');
    const compactedDir = path.join(root, 'compacted');
    mkdirSync(originalDir, { recursive: true });
    mkdirSync(compactedDir, { recursive: true });
    writeFileSync(path.join(originalDir, 'entries.jsonl'), `${original}\n`, 'utf8');
    writeFileSync(path.join(compactedDir, 'entries.jsonl'), script.compactMemoryText(original), 'utf8');

    const originalStore = new FileMemoryStore({ scope: 'user', dir: originalDir, warn: () => {} });
    const compactedStore = new FileMemoryStore({ scope: 'user', dir: compactedDir, warn: () => {} });
    originalStore.load();
    compactedStore.load();

    const byId = (entries: ReturnType<FileMemoryStore['listActive']>) =>
      [...entries].sort((left, right) => left.id.localeCompare(right.id));
    assert.deepEqual(byId(compactedStore.listActive()), byId(originalStore.listActive()));
    assert.equal(compactedStore.get('m_b')?.createdAt, '2026-12-30T10:00:00.000Z');
    assert.equal(compactedStore.get('m_a')?.tags.length, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
