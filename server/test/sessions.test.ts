import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { authHeaders, createTestServer, jsonBody } from './helpers.ts';

async function createSession(
  server: Awaited<ReturnType<typeof createTestServer>>,
  auth: { cookie: string; csrf: string },
): Promise<{ id: string; createdAt: string; updatedAt: string; model: string }> {
  const response = await server.request('/api/sessions', {
    method: 'POST',
    headers: authHeaders(auth),
    body: '{}',
  });
  assert.equal(response.status, 201);
  const body = (await jsonBody(response)) as {
    session: { id: string; createdAt: string; updatedAt: string; model: string };
  };
  return body.session;
}

test('T05 创建、列表、历史与删除（移入回收目录）', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const session = await createSession(server, auth);
    assert.equal(typeof session.id, 'string');
    assert.equal(session.model, 'gpt-4o-mini');
    assert.equal(Number.isNaN(Date.parse(session.createdAt)), false);
    const filePath = path.join(server.sessionRoot, 'alice', `${session.id}.jsonl`);
    assert.equal(existsSync(filePath), true);
    const firstLine = readFileSync(filePath, 'utf8').split('\n')[0] ?? '';
    const meta = JSON.parse(firstLine) as Record<string, unknown>;
    assert.equal(meta.type, 'meta');
    assert.equal(meta.id, session.id);
    assert.equal(meta.cwd, realpathSync(path.join(server.workspaceRoot, 'alice')));

    const second = await createSession(server, auth);
    const now = new Date();
    utimesSync(filePath, new Date(now.getTime() - 5000), new Date(now.getTime() - 5000));
    const listResponse = await server.request('/api/sessions', {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(listResponse.status, 200);
    const sessions = ((await jsonBody(listResponse)) as {
      sessions: Array<{ id: string }>;
    }).sessions;
    assert.deepEqual(
      sessions.map((item) => item.id),
      [second.id, session.id],
    );

    const history = await server.request(`/api/sessions/${session.id}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(history.status, 200);
    assert.deepEqual(await jsonBody(history), {
      sessionId: session.id,
      messages: [],
      truncated: false,
      running: false,
    });

    const deletion = await server.request(`/api/sessions/${session.id}`, {
      method: 'DELETE',
      headers: authHeaders(auth),
    });
    assert.equal(deletion.status, 204);
    assert.equal(existsSync(filePath), false);
    const trashDir = path.join(server.sessionRoot, 'alice', '.trash');
    const trashFiles = readdirSync(trashDir);
    assert.equal(trashFiles.some((name) => name.startsWith(`${session.id}-`)), true);

    const afterDelete = await server.request('/api/sessions', {
      headers: { Cookie: auth.cookie },
    });
    const remaining = ((await jsonBody(afterDelete)) as { sessions: Array<{ id: string }> }).sessions;
    assert.deepEqual(
      remaining.map((item) => item.id),
      [second.id],
    );
    const missing = await server.request(`/api/sessions/${session.id}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(missing.status, 404);
    const deleteAgain = await server.request(`/api/sessions/${session.id}`, {
      method: 'DELETE',
      headers: authHeaders(auth),
    });
    assert.equal(deleteAgain.status, 404);
  } finally {
    await server.cleanup();
  }
});

test('T03 用户 B 访问用户 A 的会话全部 404，目录互不可见', async () => {
  const server = await createTestServer({
    users: [
      { id: 'alice', username: 'alice', displayName: 'Alice' },
      { id: 'bob', username: 'bob', displayName: 'Bob' },
    ],
  });
  try {
    const alice = await server.login('alice', 'S3cret-Password');
    const bob = await server.login('bob', 'S3cret-Password');
    const session = await createSession(server, alice);
    for (const [method, suffix] of [
      ['GET', '/messages'],
      ['POST', '/runs'],
      ['POST', '/cancel'],
      ['DELETE', ''],
    ] as const) {
      const response = await server.request(`/api/sessions/${session.id}${suffix}`, {
        method,
        headers:
          method === 'GET' ? { Cookie: bob.cookie } : authHeaders(bob),
        ...(method === 'POST' && suffix === '/runs' ? { body: JSON.stringify({ input: 'hi' }) } : {}),
      });
      assert.equal(response.status, 404, `${method} ${suffix}`);
      const body = (await jsonBody(response)) as { error: { code: string } };
      assert.equal(body.error.code, 'SESSION_NOT_FOUND');
    }
    const bobList = await server.request('/api/sessions', { headers: { Cookie: bob.cookie } });
    assert.deepEqual(await jsonBody(bobList), { sessions: [] });
    const bobDir = path.join(server.sessionRoot, 'bob');
    assert.equal(
      readdirSync(bobDir).some((name) => name.startsWith(session.id)),
      false,
    );
  } finally {
    await server.cleanup();
  }
});

test('T13 历史超过上限时截断并按时间升序返回，单块超长内容被截断', async () => {
  const server = await createTestServer({ env: { WEB_HISTORY_MAX_MESSAGES: '2' } });
  try {
    const auth = await server.login();
    const session = await createSession(server, auth);
    for (const input of ['one', 'two']) {
      const response = await server.request(`/api/sessions/${session.id}/runs`, {
        method: 'POST',
        headers: authHeaders(auth),
        body: JSON.stringify({ input }),
      });
      assert.equal(response.status, 200);
      await response.text();
    }
    const history = await server.request(`/api/sessions/${session.id}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    const body = (await jsonBody(history)) as {
      messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
      truncated: boolean;
      running: boolean;
    };
    assert.equal(body.truncated, true);
    assert.equal(body.running, false);
    assert.equal(body.messages.length, 2);
    assert.equal(body.messages[0]?.role, 'user');
    assert.equal(body.messages[0]?.content[0]?.text, 'two');
    assert.equal(body.messages[1]?.role, 'assistant');

    // 直接写入一个包含超长文本块的会话文件，验证 32 KiB 内容保护
    const longSessionId = 'long-content-session';
    const meta = {
      type: 'meta',
      version: 1,
      id: longSessionId,
      createdAt: new Date().toISOString(),
      model: 'gpt-4o-mini',
      cwd: path.join(server.workspaceRoot, 'alice'),
    };
    const longText = 'a'.repeat(40_000);
    const lines = [
      JSON.stringify(meta),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: longText }] },
      }),
    ];
    writeFileSync(
      path.join(server.sessionRoot, 'alice', `${longSessionId}.jsonl`),
      `${lines.join('\n')}\n`,
    );
    const longHistory = await server.request(`/api/sessions/${longSessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(longHistory.status, 200);
    const longBody = (await jsonBody(longHistory)) as {
      messages: Array<{ content: Array<{ text?: string }> }>;
    };
    const text = longBody.messages[0]?.content[0]?.text ?? '';
    assert.ok(text.endsWith('…[truncated]'));
    assert.ok(Buffer.byteLength(text, 'utf8') <= 32 * 1024);
  } finally {
    await server.cleanup();
  }
});

test('T16 会话 id 非法、路径穿越与符号链接逃逸全部失败', async () => {
  const server = await createTestServer({
    users: [
      { id: 'alice', username: 'alice' },
      { id: 'eve', username: 'eve' },
    ],
  });
  try {
    const auth = await server.login();
    const invalidIds = ['..', 'bad id', 'a%2Fb', '%2e%2e%2fsecret'];
    for (const id of invalidIds) {
      const response = await server.request(`/api/sessions/${id}/messages`, {
        headers: { Cookie: auth.cookie },
      });
      assert.ok(
        response.status === 400 || response.status === 404,
        `${id} -> ${response.status}`,
      );
      if (response.status === 400) {
        const body = (await jsonBody(response)) as { error: { code: string } };
        assert.equal(body.error.code, 'INVALID_SESSION_ID');
      }
    }
    const traversalCreate = await server.request('/api/sessions/%2e%2e%2fescape/runs', {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'hi' }),
    });
    assert.ok(traversalCreate.status === 400 || traversalCreate.status === 404);

    // 符号链接逃逸：将用户会话目录指向根外目录
    const outsideDir = path.join(server.root, 'outside-sessions');
    mkdirSync(outsideDir, { recursive: true });
    const eveSessionDir = path.join(server.sessionRoot, 'eve');
    symlinkSync(outsideDir, eveSessionDir);
    const eveAuth = await server.login('eve', 'S3cret-Password');
    const escapeList = await server.request('/api/sessions', {
      headers: { Cookie: eveAuth.cookie },
    });
    assert.equal(escapeList.status, 403);
    const escapeCreate = await server.request('/api/sessions', {
      method: 'POST',
      headers: authHeaders(eveAuth),
      body: '{}',
    });
    assert.equal(escapeCreate.status, 403);
    assert.deepEqual(readdirSync(outsideDir), []);
  } finally {
    await server.cleanup();
  }
});

test('活跃会话容量满时优先回收空闲运行时；无空闲时返回 503', async () => {
  const server = await createTestServer({ env: { WEB_MAX_ACTIVE_SESSIONS: '1' } });
  try {
    const auth = await server.login();
    const first = await createSession(server, auth);
    const second = await createSession(server, auth);
    assert.notEqual(first.id, second.id);
    const metrics = server.metrics.render();
    assert.match(metrics, /session_evictions_total 1/);
    assert.match(metrics, /active_sessions 1/);

    // 占用唯一槽位运行，再创建新会话应 503
    const slow = await server.request(`/api/sessions/${second.id}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    const thirdAttempt = await server.request('/api/sessions', {
      method: 'POST',
      headers: authHeaders(auth),
      body: '{}',
    });
    assert.equal(thirdAttempt.status, 503);
    const body = (await jsonBody(thirdAttempt)) as { error: { code: string } };
    assert.equal(body.error.code, 'SESSION_CAPACITY');
    await server.request(`/api/sessions/${second.id}/cancel`, {
      method: 'POST',
      headers: authHeaders(auth),
    });
    await slow.text();
  } finally {
    await server.cleanup();
  }
});

test('T17 运行接口限流返回 429，窗口后可恢复', async () => {
  const server = await createTestServer({ env: { WEB_RATE_LIMIT_RUNS_PER_MIN: '1' } });
  try {
    const auth = await server.login();
    const session = await createSession(server, auth);
    const first = await server.request(`/api/sessions/${session.id}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'one' }),
    });
    assert.equal(first.status, 200);
    await first.text();
    const second = await server.request(`/api/sessions/${session.id}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'two' }),
    });
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
    server.clock.advance(61_000);
    const third = await server.request(`/api/sessions/${session.id}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'three' }),
    });
    assert.equal(third.status, 200);
    await third.text();
  } finally {
    await server.cleanup();
  }
});
