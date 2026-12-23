import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import {
  FileSession,
  InMemorySession,
  createSessionFactory,
} from '../../src/session/index.ts';
import type { Message } from '../../src/types.ts';

const META = { model: 'test-model', profile: 'code', cwd: '/work/project' };
const USER_MESSAGE: Message = { role: 'user', content: [{ type: 'text', text: '你好' }] };
const ASSISTANT_MESSAGE: Message = {
  role: 'assistant',
  content: [{ type: 'text', text: '你好！' }],
};

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-session-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readRecords(filePath: string): Record<string, unknown>[] {
  const lines = readFileSync(filePath, 'utf8').trimEnd().split('\n');
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('FileSession 新建文件时写入 meta 首行并追加消息记录', (t) => {
  const dir = createTempDir(t);
  const warnings: string[] = [];
  const session = new FileSession({
    dir,
    meta: META,
    id: 'session-1',
    warn: (message) => warnings.push(message),
  });

  assert.equal(session.id, 'session-1');
  assert.equal(session.filePath, path.join(dir, 'session-1.jsonl'));
  assert.deepEqual(session.messages, []);

  session.append(USER_MESSAGE);
  session.append(ASSISTANT_MESSAGE);
  assert.deepEqual(session.messages, [USER_MESSAGE, ASSISTANT_MESSAGE]);

  const records = readRecords(session.filePath);
  assert.equal(records.length, 3);
  const meta = records[0];
  assert.equal(meta?.type, 'meta');
  assert.equal(meta?.version, 1);
  assert.equal(meta?.id, 'session-1');
  assert.equal(meta?.model, 'test-model');
  assert.equal(meta?.profile, 'code');
  assert.equal(meta?.cwd, '/work/project');
  assert.equal(typeof meta?.createdAt, 'string');
  assert.deepEqual(records[1], { type: 'message', message: USER_MESSAGE });
  assert.deepEqual(records[2], { type: 'message', message: ASSISTANT_MESSAGE });
  assert.deepEqual(warnings, []);
});

test('FileSession 与工厂支持新建、回放与 clear 标记', (t) => {
  const dir = createTempDir(t);
  const factory = createSessionFactory({ storage: 'file', dir, meta: META });

  const memory = createSessionFactory({ storage: 'memory', meta: META }).open();
  assert.ok(memory instanceof InMemorySession);

  const first = factory.open();
  assert.ok(first instanceof FileSession);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  first.append(USER_MESSAGE);

  const reopened = factory.open({ id: first.id });
  assert.ok(reopened instanceof FileSession);
  assert.equal(reopened.id, first.id);
  assert.deepEqual(reopened.messages, [USER_MESSAGE]);
  assert.equal(reopened.meta.createdAt, first.meta.createdAt);

  const second = factory.open();
  assert.notEqual(second.id, first.id);

  reopened.clear();
  assert.deepEqual(reopened.messages, []);
  reopened.append(ASSISTANT_MESSAGE);
  const records = readRecords(reopened.filePath);
  assert.deepEqual(
    records.map((record) => record.type),
    ['meta', 'message', 'clear', 'message'],
  );

  const afterClear = factory.open({ id: reopened.id });
  assert.deepEqual(afterClear.messages, [ASSISTANT_MESSAGE]);
});

test('FileSession 忽略末尾不完整记录与未知记录类型并告警', (t) => {
  const dir = createTempDir(t);
  const session = new FileSession({ dir, meta: META, id: 'recover-1', warn: () => {} });
  session.append(USER_MESSAGE);
  appendFileSync(session.filePath, '{"type":"message","message":{"role":"user"', 'utf8');

  const firstWarnings: string[] = [];
  const recovered = new FileSession({
    dir,
    meta: META,
    id: 'recover-1',
    warn: (message) => firstWarnings.push(message),
  });
  assert.deepEqual(recovered.messages, [USER_MESSAGE]);
  assert.equal(firstWarnings.some((message) => message.includes('末尾不完整')), true);

  // 尾部补齐换行后继续追加；下一次回放会跳过损坏行并保留新旧消息。
  recovered.append(ASSISTANT_MESSAGE);
  const secondWarnings: string[] = [];
  const reopened = new FileSession({
    dir,
    meta: META,
    id: 'recover-1',
    warn: (message) => secondWarnings.push(message),
  });
  assert.deepEqual(reopened.messages, [USER_MESSAGE, ASSISTANT_MESSAGE]);
  assert.equal(secondWarnings.some((message) => message.includes('不是合法 JSON')), true);

  appendFileSync(reopened.filePath, `${JSON.stringify({ type: 'future-record' })}\n`, 'utf8');
  const thirdWarnings: string[] = [];
  const withUnknown = new FileSession({
    dir,
    meta: META,
    id: 'recover-1',
    warn: (message) => thirdWarnings.push(message),
  });
  assert.deepEqual(withUnknown.messages, [USER_MESSAGE, ASSISTANT_MESSAGE]);
  assert.equal(thirdWarnings.some((message) => message.includes('未知会话记录类型')), true);
});

test('FileSession 拒绝不安全的会话 id', (t) => {
  const dir = createTempDir(t);
  const factory = createSessionFactory({ storage: 'file', dir, meta: META });

  for (const id of ['../escape', 'a/b', '..', '.']) {
    assert.throws(
      () => factory.open({ id }),
      (error: unknown) => error instanceof HarnessError && error.code === 'SESSION_INVALID_ID',
    );
  }
  assert.equal(existsSync(path.join(dir, 'escape.jsonl')), false);
});
