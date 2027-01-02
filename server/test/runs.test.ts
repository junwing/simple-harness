import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestServer } from './helpers.ts';
import { authHeaders, createTestServer, jsonBody, parseSseText, readAllSse } from './helpers.ts';

interface EnvelopeLike {
  v?: number;
  seq?: number;
  runId?: string;
  sessionId?: string;
  type?: string;
  payload?: Record<string, unknown>;
  comment?: boolean;
  raw?: string;
}

function dataEvents(events: Array<{ event: string; data: Record<string, unknown>; comment: boolean }>) {
  return events.filter((item) => !item.comment);
}

async function createSession(server: TestServer, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await server.request('/api/sessions', {
    method: 'POST',
    headers: authHeaders(auth),
    body: '{}',
  });
  assert.equal(response.status, 201);
  const body = (await jsonBody(response)) as { session: { id: string } };
  return body.session.id;
}

async function runAndCollect(
  server: TestServer,
  auth: { cookie: string; csrf: string },
  sessionId: string,
  input: string,
): Promise<{ response: Response; text: string; events: ReturnType<typeof parseSseText> }> {
  const response = await server.request(`/api/sessions/${sessionId}/runs`, {
    method: 'POST',
    headers: authHeaders(auth),
    body: JSON.stringify({ input }),
  });
  if (response.status !== 200) {
    return { response, text: await response.text(), events: [] };
  }
  const text = await response.text();
  return { response, text, events: parseSseText(text) };
}

test('T06 普通输入 SSE 事件顺序、seq 连续与响应头符合契约', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const { response, events } = await runAndCollect(server, auth, sessionId, '你好');
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get('content-type'),
      'text/event-stream; charset=utf-8',
    );
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');

    const data = dataEvents(events);
    assert.deepEqual(
      data.map((item) => item.event),
      ['run_start', 'step_start', 'text_delta', 'text_delta', 'text_delta', 'step_end', 'run_end'],
    );
    const seqs = data.map((item) => item.data.seq as number);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7]);
    const runId = data[0]?.data.runId as string;
    assert.ok(runId.length > 0);
    for (const item of data) {
      assert.equal(item.data.v, 2);
      assert.equal(item.data.runId, runId);
      assert.equal(item.data.sessionId, sessionId);
      assert.equal(typeof item.data.ts, 'string');
    }
    assert.deepEqual(data[0]?.data.payload, {});
    assert.equal((data[2]?.data.payload as { text: string }).text, 'echo: ');
    assert.equal((data[3]?.data.payload as { text: string }).text, '你好');
    assert.equal((data[4]?.data.payload as { text: string }).text, '\n');
    const runEndPayload = data[6]?.data.payload as {
      reason: string;
      usage: { inputTokens: number; outputTokens: number };
    };
    assert.equal(runEndPayload.reason, 'completed');
    assert.deepEqual(runEndPayload.usage, { inputTokens: 10, outputTokens: 5 });

    const history = await server.request(`/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    const historyBody = (await jsonBody(history)) as {
      messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
      running: boolean;
    };
    assert.equal(historyBody.running, false);
    assert.equal(historyBody.messages.length, 2);
    assert.equal(historyBody.messages[0]?.role, 'user');
    assert.equal(historyBody.messages[1]?.content[0]?.text, 'echo: 你好\n');

    const logs = server.logs;
    const runStart = logs.find((item) => item.event === 'run.start');
    const runEnd = logs.find((item) => item.event === 'run.end');
    assert.equal(runStart?.runId, runId);
    assert.equal(runEnd?.runId, runId);
    assert.equal(runEnd?.reason, 'completed');
    assert.equal(runEnd?.cancelled, false);
  } finally {
    await server.cleanup();
  }
});

test('T06b reasoning_delta 映射为 thinking_delta 事件并原样透传 text', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const { response, events } = await runAndCollect(server, auth, sessionId, '[think]');
    assert.equal(response.status, 200);
    const data = dataEvents(events);
    assert.equal(
      data[0]?.event,
      'run_start',
    );
    assert.equal(data[1]?.event, 'step_start');
    assert.equal(data[2]?.event, 'thinking_delta');
    assert.deepEqual(data[2]?.data.payload, { text: '思考片段' });
    assert.equal(data[2]?.data.v, 2);
    assert.equal(data[3]?.event, 'text_delta');
    assert.equal(data.at(-1)?.event, 'run_end');
  } finally {
    await server.cleanup();
  }
});

test('T06c max_tokens 与 empty_output 透传到 run_end、日志与独立指标桶', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);

    const truncated = await runAndCollect(server, auth, sessionId, '[maxtokens]');
    const truncatedEvents = dataEvents(truncated.events);
    const truncatedEnd = truncatedEvents.at(-1);
    assert.equal(truncatedEnd?.event, 'run_end');
    assert.equal((truncatedEnd?.data.payload as { reason: string }).reason, 'max_tokens');
    const truncatedLogs = server.logs.filter((item) => item.event === 'run.end');
    assert.equal(truncatedLogs.at(-1)?.reason, 'max_tokens');

    const emptySessionId = await createSession(server, auth);
    const empty = await runAndCollect(server, auth, emptySessionId, '[empty]');
    const emptyEvents = dataEvents(empty.events);
    const emptyEnd = emptyEvents.at(-1);
    assert.equal(emptyEnd?.event, 'run_end');
    assert.equal((emptyEnd?.data.payload as { reason: string }).reason, 'empty_output');
    const emptyLogs = server.logs.filter((item) => item.event === 'run.end');
    assert.equal(emptyLogs.at(-1)?.reason, 'empty_output');

    const history = await server.request(`/api/sessions/${emptySessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    const historyBody = (await jsonBody(history)) as {
      messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
    };
    assert.equal(historyBody.messages.length, 1);
    assert.equal(historyBody.messages[0]?.role, 'user');

    const metrics = server.metrics.render();
    assert.match(metrics, /runs_finished_total\{reason="max_tokens"\} 1/);
    assert.match(metrics, /runs_finished_total\{reason="empty_output"\} 1/);
    assert.match(metrics, /runs_finished_total\{reason="completed"\} 0/);
  } finally {
    await server.cleanup();
  }
});

test('T07 工具调用事件：文件存在成功，文件不存在失败回填且最终文本正常', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const helloPath = path.join(server.workspaceRoot, 'alice', 'hello.txt');
    writeFileSync(helloPath, 'hello', 'utf8');

    const ok = await runAndCollect(server, auth, sessionId, '[tool]');
    const okEvents = dataEvents(ok.events);
    const toolStarts = okEvents.filter((item) => item.event === 'tool_start');
    const toolEnds = okEvents.filter((item) => item.event === 'tool_end');
    assert.equal(toolStarts.length, 1);
    assert.equal(toolEnds.length, 1);
    const call = (toolStarts[0]?.data.payload as { call: { id: string; name: string } }).call;
    assert.equal(call.name, 'read_file');
    const result = (toolEnds[0]?.data.payload as {
      result: { callId: string; content: string; isError: boolean };
    }).result;
    assert.equal(result.callId, call.id);
    assert.equal(result.isError, false);
    assert.match(result.content, /hello/);
    const texts = okEvents
      .filter((item) => item.event === 'text_delta')
      .map((item) => (item.data.payload as { text: string }).text)
      .join('');
    assert.equal(texts, 'tool done');
    assert.equal(
      (okEvents[okEvents.length - 1]?.data.payload as { reason: string }).reason,
      'completed',
    );

    rmSync(helloPath);
    const failed = await runAndCollect(server, auth, sessionId, '[tool]');
    const failedEvents = dataEvents(failed.events);
    const failedEnd = failedEvents.find((item) => item.event === 'tool_end');
    const failedResult = (failedEnd?.data.payload as {
      result: { isError: boolean; content: string };
    }).result;
    assert.equal(failedResult.isError, true);
    assert.equal(failedResult.content.length > 0, true);
    assert.equal(failedEvents.some((item) => item.event === 'run_end'), true);
    const toolCallLogs = server.logs.filter((item) => item.event === 'tool.call');
    assert.equal(toolCallLogs.length, 2);
    assert.equal(toolCallLogs[0]?.tool, 'read_file');
    assert.equal(toolCallLogs[1]?.isError, true);
  } finally {
    await server.cleanup();
  }
});

test('T08 同会话并发运行返回 409，不同会话并发允许', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionA = await createSession(server, auth);
    const sessionB = await createSession(server, auth);
    const slow = await server.request(`/api/sessions/${sessionA}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    const conflict = await server.request(`/api/sessions/${sessionA}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'again' }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = (await jsonBody(conflict)) as { error: { code: string } };
    assert.equal(conflictBody.error.code, 'RUN_IN_PROGRESS');
    assert.match(conflict.headers.get('content-type') ?? '', /application\/json/);

    const other = await runAndCollect(server, auth, sessionB, 'other');
    assert.equal(other.response.status, 200);
    assert.equal(dataEvents(other.events)[0]?.event, 'run_start');

    const middle = await server.request(`/api/sessions/${sessionA}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(((await jsonBody(middle)) as { running: boolean }).running, true);

    const cancel = await server.request(`/api/sessions/${sessionA}/cancel`, {
      method: 'POST',
      headers: authHeaders(auth),
    });
    assert.equal(cancel.status, 202);
    assert.deepEqual(await jsonBody(cancel), { cancelled: true });
    const slowText = await slow.text();
    const slowEvents = parseSseText(slowText);
    const last = dataEvents(slowEvents).at(-1);
    assert.equal(last?.event, 'run_error');
    assert.equal((last?.data.payload as { code: string }).code, 'ABORTED');
  } finally {
    await server.cleanup();
  }
});

test('T09 取消运行收到 run_error(ABORTED)，锁及时释放并可再次运行', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const slow = await server.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    const cancel = await server.request(`/api/sessions/${sessionId}/cancel`, {
      method: 'POST',
      headers: authHeaders(auth),
    });
    assert.equal(cancel.status, 202);
    const text = await slow.text();
    const events = parseSseText(text);
    const last = dataEvents(events).at(-1);
    assert.equal(last?.event, 'run_error');
    assert.equal((last?.data.payload as { code: string }).code, 'ABORTED');

    const history = await server.request(`/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    const historyBody = (await jsonBody(history)) as { running: boolean };
    assert.equal(historyBody.running, false);
    const runEnd = server.logs.filter((item) => item.event === 'run.end').at(-1);
    assert.equal(runEnd?.reason, 'cancelled');
    assert.equal(runEnd?.cancelled, true);

    const next = await runAndCollect(server, auth, sessionId, '继续');
    assert.equal(next.response.status, 200);
    const nextData = dataEvents(next.events);
    assert.equal(nextData.at(-1)?.event, 'run_end');

    // 没有活动运行时取消返回 409
    const cancelIdle = await server.request(`/api/sessions/${sessionId}/cancel`, {
      method: 'POST',
      headers: authHeaders(auth),
    });
    assert.equal(cancelIdle.status, 409);
    const idleBody = (await jsonBody(cancelIdle)) as { error: { code: string } };
    assert.equal(idleBody.error.code, 'NO_ACTIVE_RUN');
  } finally {
    await server.cleanup();
  }
});

test('T10 客户端断开连接中止运行并释放锁', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const slow = await server.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    const reader = slow.body?.getReader();
    assert.ok(reader);
    await reader.cancel();
    let running = true;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const history = await server.request(`/api/sessions/${sessionId}/messages`, {
        headers: { Cookie: auth.cookie },
      });
      running = ((await jsonBody(history)) as { running: boolean }).running;
      if (!running) {
        break;
      }
    }
    assert.equal(running, false);
    const next = await runAndCollect(server, auth, sessionId, 'after disconnect');
    assert.equal(next.response.status, 200);
    assert.equal(dataEvents(next.events).at(-1)?.event, 'run_end');
  } finally {
    await server.cleanup();
  }
});

test('T11 模型错误固定以流内 run_error(PROVIDER_ERROR) 返回', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const result = await runAndCollect(server, auth, sessionId, '[error]');
    assert.equal(result.response.status, 200);
    assert.match(result.response.headers.get('content-type') ?? '', /text\/event-stream/);
    const events = result.events;
    const last = dataEvents(events).at(-1);
    assert.equal(last?.event, 'run_error');
    const payload = last?.data.payload as { code: string; message: string };
    assert.equal(payload.code, 'PROVIDER_ERROR');
    assert.equal(payload.message.includes('at '), false);
    assert.equal(payload.message.includes('stack'), false);
    assert.match(server.metrics.render(), /provider_errors_total\{status="500"\} 1/);
    const history = await server.request(`/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    assert.equal(((await jsonBody(history)) as { running: boolean }).running, false);
    const again = await runAndCollect(server, auth, sessionId, 'ok');
    assert.equal(again.response.status, 200);
  } finally {
    await server.cleanup();
  }
});

test('T12 达到 maxSteps 时 run_end 为 max_steps 且工具结果成对写入', async () => {
  const server = await createTestServer({
    baseConfigOverride: (config) => ({
      ...config,
      agent: { ...config.agent, maxSteps: 1 },
    }),
  });
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    writeFileSync(path.join(server.workspaceRoot, 'alice', 'hello.txt'), 'hello', 'utf8');
    const result = await runAndCollect(server, auth, sessionId, '[tool]');
    const data = dataEvents(result.events);
    const end = data.at(-1);
    assert.equal(end?.event, 'run_end');
    assert.equal((end?.data.payload as { reason: string }).reason, 'max_steps');
    assert.equal(data.some((item) => item.event === 'tool_start'), true);
    assert.equal(data.some((item) => item.event === 'tool_end'), true);
    const history = await server.request(`/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    });
    const body = (await jsonBody(history)) as {
      messages: Array<{ role: string; content: Array<{ type: string }> }>;
    };
    const toolUse = body.messages[1]?.content.find((block) => block.type === 'tool_use');
    const toolResult = body.messages[2]?.content.find((block) => block.type === 'tool_result');
    assert.ok(toolUse);
    assert.ok(toolResult);
  } finally {
    await server.cleanup();
  }
});

test('空闲流按心跳间隔发送 : ping 注释且不影响 seq', async () => {
  const server = await createTestServer({ env: { WEB_HEARTBEAT_MS: '50' } });
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const result = await runAndCollect(server, auth, sessionId, '[slow]');
    assert.ok(result.text.includes(': ping'));
    const comments = result.events.filter((item) => item.comment);
    assert.ok(comments.length >= 1);
    assert.equal(comments.every((item) => item.raw.trim() === ': ping'), true);
    const data = dataEvents(result.events);
    assert.deepEqual(
      data.map((item) => item.data.seq as number),
      data.map((_, index) => index + 1),
    );
  } finally {
    await server.cleanup();
  }
});

test('输入校验、请求体限制与非法 JSON 返回对应错误码', async () => {
  const server = await createTestServer({
    env: { WEB_MAX_INPUT_CHARS: '5', WEB_JSON_BODY_LIMIT_BYTES: '128' },
  });
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const run = (body: string) =>
      server.request(`/api/sessions/${sessionId}/runs`, {
        method: 'POST',
        headers: authHeaders(auth),
        body,
      });
    const empty = await run(JSON.stringify({ input: '   ' }));
    assert.equal(empty.status, 400);
    assert.equal(((await jsonBody(empty)) as { error: { code: string } }).error.code, 'INVALID_INPUT');
    const tooLong = await run(JSON.stringify({ input: '123456' }));
    assert.equal(tooLong.status, 400);
    assert.equal(((await jsonBody(tooLong)) as { error: { code: string } }).error.code, 'INVALID_INPUT');
    const badJson = await run('{not json');
    assert.equal(badJson.status, 400);
    assert.equal(((await jsonBody(badJson)) as { error: { code: string } }).error.code, 'INVALID_BODY');
    const tooLarge = await server.request('/api/sessions', {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: 'x'.repeat(200) }),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(
      ((await jsonBody(tooLarge)) as { error: { code: string } }).error.code,
      'PAYLOAD_TOO_LARGE',
    );
    const noContentType = await server.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'X-CSRF-Token': auth.csrf },
      body: JSON.stringify({ input: 'ok' }),
    });
    assert.equal(noContentType.status, 400);
  } finally {
    await server.cleanup();
  }
});

test('T14 重启后旧会话历史完整回放并可继续对话', async () => {
  const server1 = await createTestServer();
  let server2: TestServer | undefined;
  try {
    const auth1 = await server1.login();
    const sessionId = await createSession(server1, auth1);
    const first = await runAndCollect(server1, auth1, sessionId, '第一轮');
    assert.equal(first.response.status, 200);
    const historyBefore = (await jsonBody(
      await server1.request(`/api/sessions/${sessionId}/messages`, {
        headers: { Cookie: auth1.cookie },
      }),
    )) as { messages: unknown[] };
    assert.equal(historyBefore.messages.length, 2);
    await server1.manager.shutdown(100);

    server2 = await createTestServer({ existingRoot: server1.root });
    const auth2 = await server2.login();
    const list = (await jsonBody(
      await server2.request('/api/sessions', { headers: { Cookie: auth2.cookie } }),
    )) as { sessions: Array<{ id: string }> };
    assert.equal(list.sessions.some((item) => item.id === sessionId), true);
    const historyAfter = (await jsonBody(
      await server2.request(`/api/sessions/${sessionId}/messages`, {
        headers: { Cookie: auth2.cookie },
      }),
    )) as { messages: unknown[] };
    assert.deepEqual(historyAfter.messages, historyBefore.messages);
    const second = await runAndCollect(server2, auth2, sessionId, '第二轮');
    assert.equal(second.response.status, 200);
    const historyFinal = (await jsonBody(
      await server2.request(`/api/sessions/${sessionId}/messages`, {
        headers: { Cookie: auth2.cookie },
      }),
    )) as { messages: unknown[] };
    assert.equal(historyFinal.messages.length, 4);
  } finally {
    if (server2 !== undefined) {
      await server2.cleanup();
    } else {
      await server1.cleanup();
    }
  }
});

test('优雅关闭：在途运行收到 SHUTTING_DOWN，ready 变 503，运行时关闭', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const sessionId = await createSession(server, auth);
    const slow = await server.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      headers: authHeaders(auth),
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    server.lifecycle.shuttingDown = true;
    const [shutdownResult, text] = await Promise.all([
      server.manager.shutdown(2000),
      slow.text(),
    ]);
    assert.equal(shutdownResult.timedOut, false);
    const events = parseSseText(text);
    const last = dataEvents(events).at(-1);
    assert.equal(last?.event, 'run_error');
    assert.equal((last?.data.payload as { code: string }).code, 'SHUTTING_DOWN');
    const ready = await server.request('/api/ready');
    assert.equal(ready.status, 503);
    assert.equal(((await jsonBody(ready)) as { status: string }).status, 'not_ready');
    assert.equal(server.manager.getActiveSessionCount(), 0);
    const metrics = server.metrics.render();
    assert.match(metrics, /active_sessions 0/);
    assert.match(metrics, /runs_finished_total\{reason="cancelled"\} 1/);
  } finally {
    await server.cleanup();
  }
});

test('指标端点保护、静态资源缓存与 SPA fallback、API 404 为 JSON', async () => {
  const server = await createTestServer({
    staticFiles: {
      'index.html': '<!doctype html><div id="root"></div>',
      'assets/app-abc123.js': 'console.log(1)',
    },
  });
  try {
    const metrics = await server.request('/api/metrics');
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get('content-type') ?? '', /text\/plain/);
    const metricsText = await metrics.text();
    for (const name of [
      'http_requests_total',
      'sse_active_connections',
      'runs_started_total',
      'runs_finished_total',
      'active_sessions',
      'session_evictions_total',
      'provider_errors_total',
    ]) {
      assert.ok(metricsText.includes(name), name);
    }

    const index = await server.request('/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(index.headers.get('cache-control'), 'no-cache');
    assert.match(index.headers.get('content-security-policy') ?? '', /script-src 'self'/);

    const asset = await server.request('/assets/app-abc123.js');
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('cache-control') ?? '', /immutable/);
    assert.match(asset.headers.get('content-type') ?? '', /javascript/);

    const spa = await server.request('/sessions/abc');
    assert.equal(spa.status, 200);
    assert.match(await spa.text(), /id="root"/);

    const apiMissing = await server.request('/api/not-found');
    assert.equal(apiMissing.status, 404);
    assert.match(apiMissing.headers.get('content-type') ?? '', /application\/json/);
    const apiBody = (await jsonBody(apiMissing)) as { error: { code: string } };
    assert.equal(apiBody.error.code, 'NOT_FOUND');

    const traversal = await server.request('/assets/..%2f..%2fsecret.txt');
    assert.equal(traversal.status, 404);

    // 静态目录内符号链接指向外部文件必须拒绝
    const outsideFile = path.join(server.root, 'secret.txt');
    writeFileSync(outsideFile, 'secret', 'utf8');
    const staticDir = path.join(server.root, 'static');
    symlinkSync(outsideFile, path.join(staticDir, 'leak.txt'));
    const leak = await server.request('/leak.txt');
    assert.equal(leak.status, 404);
  } finally {
    await server.cleanup();
  }

  const tokenServer = await createTestServer({ env: { WEB_METRICS_TOKEN: 'metrics-secret' } });
  try {
    const denied = await tokenServer.request('/api/metrics');
    assert.equal(denied.status, 401);
    const wrong = await tokenServer.request('/api/metrics', {
      headers: { Authorization: 'Bearer wrong' },
    });
    assert.equal(wrong.status, 401);
    const allowed = await tokenServer.request('/api/metrics', {
      headers: { Authorization: 'Bearer metrics-secret' },
    });
    assert.equal(allowed.status, 200);
  } finally {
    await tokenServer.cleanup();
  }

  const remoteServer = await createTestServer({ remoteAddress: '10.0.0.9' });
  try {
    const denied = await remoteServer.request('/api/metrics');
    assert.equal(denied.status, 404);
  } finally {
    await remoteServer.cleanup();
  }
});

test('静态目录不存在时非 API 请求回退 404 JSON', async () => {
  const server = await createTestServer();
  try {
    const response = await server.request('/any/path');
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  } finally {
    await server.cleanup();
  }
});

void mkdirSync;
void existsSync;
void readAllSse;
void (null as unknown as EnvelopeLike);
