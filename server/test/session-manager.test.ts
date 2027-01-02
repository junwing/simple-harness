import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { HarnessRuntime } from 'learn-agent';
import type { RuntimeFactory } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { createTestServer } from './helpers.ts';

interface FakeRuntimeCounters {
  created: string[];
  closed: string[];
}

function createFakeRuntimeFactory(
  counters: FakeRuntimeCounters,
  options: { delayMs?: number } = {},
): RuntimeFactory {
  return async ({ sessionId, workspaceDir, sessionDir }) => {
    if (options.delayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
    if (!existsSync(sessionFile)) {
      writeFileSync(
        sessionFile,
        `${JSON.stringify({
          type: 'meta',
          version: 1,
          id: sessionId,
          createdAt: new Date().toISOString(),
          model: 'gpt-4o-mini',
          cwd: workspaceDir,
        })}\n`,
      );
    }
    counters.created.push(sessionId);
    const session = {
      id: sessionId,
      messages: [],
      thinking: [],
      append() {},
      appendThinking() {},
      clear() {},
    };
    const runtime: HarnessRuntime = {
      session,
      provider: {
        name: 'fake',
        stream() {
          return (async function* () {})();
        },
      },
      agent: {
        session,
        run() {
          return (async function* () {})();
        },
      },
      async close() {
        counters.closed.push(sessionId);
      },
    };
    return runtime;
  };
}

test('空闲会话按 TTL 回收并调用 runtime.close()', async () => {
  const counters: FakeRuntimeCounters = { created: [], closed: [] };
  const server = await createTestServer({
    env: { WEB_SESSION_IDLE_TTL_MS: '1000' },
    createRuntime: createFakeRuntimeFactory(counters),
  });
  try {
    const summary = await server.manager.createSession('alice');
    assert.equal(server.manager.getActiveSessionCount(), 1);
    server.clock.advance(500);
    assert.equal(server.manager.evictIdle(), 0);
    server.clock.advance(600);
    assert.equal(server.manager.evictIdle(), 1);
    assert.equal(server.manager.getActiveSessionCount(), 0);
    assert.deepEqual(counters.closed, [summary.id]);
    assert.match(server.metrics.render(), /session_evictions_total 1/);
    assert.match(server.metrics.render(), /active_sessions 0/);
  } finally {
    await server.cleanup();
  }
});

test('容量上限下优先回收最久未活跃空闲运行时，运行中会话不被回收', async () => {
  const counters: FakeRuntimeCounters = { created: [], closed: [] };
  const server = await createTestServer({
    env: { WEB_MAX_ACTIVE_SESSIONS: '1' },
    createRuntime: createFakeRuntimeFactory(counters),
  });
  try {
    const first = await server.manager.createSession('alice');
    const second = await server.manager.createSession('alice');
    assert.deepEqual(counters.closed, [first.id]);
    assert.equal(server.manager.getActiveSessionCount(), 1);

    const handle = await server.manager.startRun('alice', second.id);
    await assert.rejects(
      () => server.manager.createSession('alice'),
      (error: unknown) => error instanceof ApiError && error.status === 503 && error.code === 'SESSION_CAPACITY',
    );
    assert.equal(server.manager.getActiveSessionCount(), 1);
    handle.finish();
    const third = await server.manager.createSession('alice');
    assert.notEqual(third.id, second.id);
    assert.deepEqual(counters.closed, [first.id, second.id]);
  } finally {
    await server.cleanup();
  }
});

test('并发加载同一会话时只创建一次运行时', async () => {
  const counters: FakeRuntimeCounters = { created: [], closed: [] };
  const server = await createTestServer({
    createRuntime: createFakeRuntimeFactory(counters, { delayMs: 30 }),
  });
  try {
    const sessionId = 'dedupe-session';
    const dir = path.join(server.sessionRoot, 'alice');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        type: 'meta',
        version: 1,
        id: sessionId,
        createdAt: new Date().toISOString(),
        model: 'gpt-4o-mini',
        cwd: path.join(server.workspaceRoot, 'alice'),
      })}\n`,
    );
    const [a, b] = await Promise.all([
      server.manager.getMessages('alice', sessionId),
      server.manager.getMessages('alice', sessionId),
    ]);
    assert.equal(a.sessionId, sessionId);
    assert.equal(b.sessionId, sessionId);
    assert.equal(counters.created.length, 1);
    assert.equal(counters.created[0], sessionId);
  } finally {
    await server.cleanup();
  }
});

test('删除运行中的会话返回 409，空闲删除移入回收目录并关闭运行时', async () => {
  const counters: FakeRuntimeCounters = { created: [], closed: [] };
  const server = await createTestServer({
    createRuntime: createFakeRuntimeFactory(counters),
  });
  try {
    const summary = await server.manager.createSession('alice');
    const handle = await server.manager.startRun('alice', summary.id);
    await assert.rejects(
      () => server.manager.deleteSession('alice', summary.id),
      (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'RUN_IN_PROGRESS',
    );
    handle.finish();
    await server.manager.deleteSession('alice', summary.id);
    assert.deepEqual(counters.closed, [summary.id]);
    assert.equal(server.manager.getActiveSessionCount(), 0);
    const trash = path.join(server.sessionRoot, 'alice', '.trash');
    assert.equal(readdirSync(trash).some((name) => name.startsWith(`${summary.id}-`)), true);
  } finally {
    await server.cleanup();
  }
});

test('优雅关闭等待超时返回 timedOut 并仍关闭运行时', async () => {
  const counters: FakeRuntimeCounters = { created: [], closed: [] };
  const server = await createTestServer({
    createRuntime: createFakeRuntimeFactory(counters),
  });
  try {
    const summary = await server.manager.createSession('alice');
    const handle = await server.manager.startRun('alice', summary.id);
    const started = Date.now();
    const result = await server.manager.shutdown(50);
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(counters.closed, [summary.id]);
    assert.equal(server.manager.getActiveSessionCount(), 0);
    assert.equal(
      server.logs.some((item) => item.event === 'shutdown.drain_timeout'),
      true,
    );
    handle.finish();
    // 关闭可重复调用
    const second = await server.manager.shutdown(50);
    assert.equal(second.timedOut, true);
  } finally {
    await server.cleanup();
  }
});
