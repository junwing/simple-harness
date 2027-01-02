import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunEventEnvelope, encodeSseEvent } from '@harness/web-contract';
import { App } from '../src/App.tsx';
import { Composer } from '../src/components/Composer.tsx';
import { MessageList } from '../src/components/MessageList.tsx';
import { ToolCard } from '../src/components/ToolCard.tsx';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function errorResponse(code: string, message: string, status: number, headers = {}): Response {
  return jsonResponse(
    { error: { code, message, requestId: 'req-test' } },
    status,
    headers,
  );
}

type SseController = ReadableStreamDefaultController<Uint8Array>;

function sseResponse(
  onReady: (controller: SseController) => void,
  signal?: AbortSignal | null,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      onReady(controller);
      signal?.addEventListener('abort', () => {
        try {
          const error = new Error('aborted');
          error.name = 'AbortError';
          controller.error(error);
        } catch {
          // 流已关闭
        }
      });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function envelope(
  seq: number,
  type: Parameters<typeof createRunEventEnvelope>[0]['type'],
  payload: never,
) {
  return encodeSseEvent(
    createRunEventEnvelope({
      seq,
      runId: 'run-1',
      sessionId: 'session-1',
      type,
      payload,
      ts: '2026-01-01T00:00:00.000Z',
    }),
  );
}

function enqueueFrame(controller: SseController, text: string) {
  controller.enqueue(new TextEncoder().encode(text));
}

const encoder = new TextEncoder();

beforeEach(() => {
  document.cookie = 'harness_csrf=csrf-123; path=/';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App 登录流程', () => {
  it('未登录展示登录页，错误密码显示统一文案，429 显示剩余秒数，成功后进入主界面', async () => {
    let loginCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/me') {
        return errorResponse('AUTH_REQUIRED', '需要登录', 401);
      }
      if (url === '/api/auth/login') {
        loginCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          username: string;
          password: string;
        };
        if (body.password === 'wrong') {
          return errorResponse('AUTH_INVALID', '用户名或密码错误', 401);
        }
        if (body.password === 'locked') {
          return errorResponse('RATE_LIMITED', '登录尝试过于频繁', 429, { 'Retry-After': '30' });
        }
        return jsonResponse({
          user: { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member' },
        });
      }
      if (url === '/api/meta') {
        return jsonResponse({
          model: 'gpt-4o-mini',
          contractVersion: 1,
          limits: {
            maxInputChars: 32768,
            heartbeatMs: 10000,
            historyMaxMessages: 200,
            sessionListMax: 200,
          },
        });
      }
      if (url === '/api/sessions') {
        return jsonResponse({ sessions: [] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const username = await screen.findByLabelText('用户名');
    const password = screen.getByLabelText('密码');

    fireEvent.change(username, { target: { value: 'alice' } });
    fireEvent.change(password, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('用户名或密码错误');

    fireEvent.change(password, { target: { value: 'locked' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText(/30 秒后重试/)).toBeInTheDocument();

    fireEvent.change(password, { target: { value: 'correct' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('gpt-4o-mini')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建会话' })).toBeInTheDocument();
    expect(loginCalls).toBe(3);
  });
});

describe('App 会话与运行交互', () => {
  it('新建会话、发送消息、流式渲染文本/工具/用量、完成恢复，以及 409 提示刷新', async () => {
    let sseController: SseController | undefined;
    let runCalls = 0;
    let messageCalls = 0;
    const sessions = [
      {
        id: 'session-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        model: 'gpt-4o-mini',
      },
    ];
    let created = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url === '/api/me') {
        return jsonResponse({
          user: { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member' },
        });
      }
      if (url === '/api/meta') {
        return jsonResponse({
          model: 'gpt-4o-mini',
          contractVersion: 1,
          limits: {
            maxInputChars: 32768,
            heartbeatMs: 10000,
            historyMaxMessages: 200,
            sessionListMax: 200,
          },
        });
      }
      if (url === '/api/sessions' && method === 'GET') {
        return jsonResponse({ sessions: created ? sessions : [] });
      }
      if (url === '/api/sessions' && method === 'POST') {
        created = true;
        return jsonResponse({ session: sessions[0] }, 201);
      }
      if (url === '/api/sessions/session-1/runs' && method === 'POST') {
        runCalls += 1;
        if (runCalls === 1) {
          return sseResponse((controller) => {
            sseController = controller;
          }, init?.signal);
        }
        return errorResponse('RUN_IN_PROGRESS', '该会话已有运行中的任务', 409);
      }
      if (url === '/api/sessions/session-1/messages') {
        messageCalls += 1;
        return jsonResponse({
          sessionId: 'session-1',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '你好' }] },
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'echo: 你好\n' }],
            },
          ],
          truncated: false,
          running: false,
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '新建会话' }));
    await screen.findByText('session-');

    const textarea = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(textarea, { target: { value: '你好' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText('你好')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '停止' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('运行中…')).toBeDisabled();

    const runCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith('/api/sessions/session-1/runs'),
    );
    expect(runCall).toBeDefined();
    const headers = runCall?.[1]?.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('csrf-123');
    expect(runCall?.[1]?.body).toBe(JSON.stringify({ input: '你好' }));

    await waitFor(() => expect(sseController).toBeDefined());
    await act(async () => {
      enqueueFrame(sseController as SseController, envelope(1, 'run_start', {} as never));
      enqueueFrame(
        sseController as SseController,
        envelope(2, 'step_start', { step: 1 } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(3, 'text_delta', { text: 'Hello **world**' } as never),
      );
    });
    await waitFor(() => expect(container.querySelector('.markdown strong')).toHaveTextContent('world'));

    const call = { id: 'call-1', name: 'read_file', input: { path: 'hello.txt' } };
    await act(async () => {
      enqueueFrame(sseController as SseController, envelope(4, 'tool_start', { call } as never));
      enqueueFrame(
        sseController as SseController,
        envelope(5, 'tool_end', {
          call,
          result: { callId: 'call-1', content: 'hello', isError: false },
        } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(6, 'step_end', { step: 1 } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(7, 'run_end', {
          reason: 'completed',
          usage: { inputTokens: 10, outputTokens: 5 },
        } as never),
      );
      (sseController as SseController).close();
    });

    expect(await screen.findByText('read_file')).toBeInTheDocument();
    expect(screen.getByText('hello')).toBeInTheDocument();
    expect(await screen.findByText(/输入 token：10/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '发送' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();

    // 第二次运行返回 409，提示并刷新历史
    fireEvent.change(textarea, { target: { value: 'again' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('该会话已有运行中的任务')).toBeInTheDocument();
    await waitFor(() => expect(messageCalls).toBeGreaterThanOrEqual(1));
  });

  it('点击停止中止运行、取消服务端任务并显示已取消', async () => {
    let cancelCalled = false;
    let abortObserved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url === '/api/me') {
        return jsonResponse({
          user: { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member' },
        });
      }
      if (url === '/api/meta') {
        return jsonResponse({
          model: 'gpt-4o-mini',
          contractVersion: 1,
          limits: {
            maxInputChars: 32768,
            heartbeatMs: 10000,
            historyMaxMessages: 200,
            sessionListMax: 200,
          },
        });
      }
      if (url === '/api/sessions' && method === 'GET') {
        return jsonResponse({ sessions: [] });
      }
      if (url === '/api/sessions' && method === 'POST') {
        return jsonResponse(
          {
            session: {
              id: 'session-1',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              model: 'gpt-4o-mini',
            },
          },
          201,
        );
      }
      if (url === '/api/sessions/session-1/runs') {
        return sseResponse((controller) => {
          controller.enqueue(encoder.encode(envelope(1, 'run_start', {} as never)));
          init?.signal?.addEventListener('abort', () => {
            abortObserved = true;
          });
        }, init?.signal);
      }
      if (url === '/api/sessions/session-1/cancel') {
        cancelCalled = true;
        return jsonResponse({ cancelled: true }, 202);
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '新建会话' }));
    await screen.findByText('session-');
    fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: 'slow' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const stop = await screen.findByRole('button', { name: '停止' });
    fireEvent.click(stop);
    expect(await screen.findByText('已取消')).toBeInTheDocument();
    await waitFor(() => expect(cancelCalled).toBe(true));
    expect(abortObserved).toBe(true);
    expect(await screen.findByRole('button', { name: '发送' })).toBeInTheDocument();
  });
});

describe('Composer 与展示组件', () => {
  it('IME 组合输入与 Shift+Enter 不发送，普通 Enter 发送且空内容不发送', () => {
    const onSend = vi.fn();
    render(<Composer disabled={false} running={false} onSend={onSend} onStop={() => undefined} />);
    const textarea = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(textarea, { target: { value: 'hello' } });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('hello');

    fireEvent.change(textarea, { target: { value: '   ' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('运行中禁用输入并只显示停止按钮', () => {
    const onStop = vi.fn();
    render(<Composer disabled={false} running onSend={() => undefined} onStop={onStop} />);
    expect(screen.getByPlaceholderText('运行中…')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('ToolCard 超过 2000 字符的结果默认折叠并可展开', () => {
    const longContent = 'x'.repeat(2500);
    const { container } = render(
      <ToolCard
        tool={{
          call: { id: 'c1', name: 'read_file', input: { path: 'big.txt' } },
          result: { callId: 'c1', content: longContent, isError: false },
          status: 'done',
        }}
      />,
    );
    const expand = screen.getByRole('button', { name: '展开' });
    const preBefore = Array.from(container.querySelectorAll('.tool-pre')).at(-1)?.textContent ?? '';
    expect(preBefore.length).toBeLessThan(2500);
    fireEvent.click(expand);
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument();
    const preAfter = Array.from(container.querySelectorAll('.tool-pre')).at(-1)?.textContent ?? '';
    expect(preAfter).toBe(longContent);
  });

  it('ToolCard 透传并渲染大工具结果 stub 文本，展开后可见完整预览与省略标记', () => {
    const preview = 'p'.repeat(4096);
    const stub = [
      '[tool result stored: 21621 bytes]',
      'file: /tmp/project/.harness/results/9f2c4e1b.txt',
      'preview (first 4096 bytes):',
      preview,
      '[omitted 17525 bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]',
    ].join('\n');
    const { container } = render(
      <ToolCard
        tool={{
          call: { id: 'c2', name: 'read_file', input: { path: 'big.txt' } },
          result: { callId: 'c2', content: stub, isError: false },
          status: 'done',
        }}
      />,
    );
    const expand = screen.getByRole('button', { name: '展开' });
    fireEvent.click(expand);
    const rendered = Array.from(container.querySelectorAll('.tool-pre')).at(-1)?.textContent ?? '';
    expect(rendered).toBe(stub);
    expect(rendered).toContain('[tool result stored: 21621 bytes]');
    expect(rendered).toContain('preview (first 4096 bytes):');
    expect(rendered).toContain('[omitted 17525 bytes;');
  });

  it('用户输入与助手 Markdown 中的 XSS 均不会执行或注入节点', () => {
    const { container } = render(
      <MessageList
        loading={false}
        messages={[
          {
            id: 'u1',
            role: 'user',
            text: '<img src=x onerror=alert(1)>',
            tools: [],
          },
          {
            id: 'a1',
            role: 'assistant',
            text: '<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n\n**safe**',
            tools: [],
          },
        ]}
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.innerHTML).not.toContain('<script');
    expect(container.innerHTML).not.toContain('<img');
    expect(
      Array.from(container.querySelectorAll('a')).some((link) =>
        (link.getAttribute('href') ?? '').toLowerCase().startsWith('javascript:'),
      ),
    ).toBe(false);
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector('.markdown strong')).toHaveTextContent('safe');
  });
});

describe('App 思考事件与契约前向兼容', () => {
  it('thinking_delta 被忽略且不中断流，未知 run_end.reason 仍触发收尾', async () => {
    let sseController: SseController | undefined;
    let created = false;
    const session = {
      id: 'session-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: 'gpt-4o-mini',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url === '/api/me') {
        return jsonResponse({
          user: { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member' },
        });
      }
      if (url === '/api/meta') {
        return jsonResponse({
          model: 'gpt-4o-mini',
          contractVersion: 2,
          limits: {
            maxInputChars: 32768,
            heartbeatMs: 10000,
            historyMaxMessages: 200,
            sessionListMax: 200,
          },
        });
      }
      if (url === '/api/sessions' && method === 'GET') {
        return jsonResponse({ sessions: created ? [session] : [] });
      }
      if (url === '/api/sessions' && method === 'POST') {
        created = true;
        return jsonResponse({ session }, 201);
      }
      if (url === '/api/sessions/session-1/runs' && method === 'POST') {
        return sseResponse((controller) => {
          sseController = controller;
        }, init?.signal);
      }
      if (url === '/api/sessions/session-1/messages') {
        return jsonResponse({
          sessionId: 'session-1',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '你好' }] },
            { role: 'assistant', content: [{ type: 'text', text: '最终回答' }] },
          ],
          truncated: false,
          running: false,
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '新建会话' }));
    await screen.findByText('session-');
    fireEvent.change(screen.getByPlaceholderText(/输入消息/), { target: { value: '你好' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sseController).toBeDefined());

    await act(async () => {
      enqueueFrame(sseController as SseController, envelope(1, 'run_start', {} as never));
      enqueueFrame(
        sseController as SseController,
        envelope(2, 'step_start', { step: 1 } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(3, 'thinking_delta', { text: '隐藏思考内容' } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(4, 'text_delta', { text: '最终回答' } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(5, 'step_end', { step: 1 } as never),
      );
      enqueueFrame(
        sseController as SseController,
        envelope(6, 'run_end', { reason: 'future_reason' } as never),
      );
      (sseController as SseController).close();
    });

    expect(await screen.findByText('最终回答')).toBeInTheDocument();
    expect(screen.queryByText('隐藏思考内容')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '发送' })).toBeInTheDocument();
  });
});
