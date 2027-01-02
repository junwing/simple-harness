import { randomUUID } from 'node:crypto';
import { ProviderError } from 'learn-agent';
import type { ChatRequest, Message, Provider, ProviderEvent } from 'learn-agent';

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError();
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractUserInput(message: Message): string {
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function hasToolResult(message: Message): boolean {
  return message.content.some((block) => block.type === 'tool_result');
}

/**
 * 开发/测试用 Fake Provider（不发起任何网络请求）。
 * - 普通文本：3 个 text_delta 回显输入前 80 字符 + usage + finish
 * - 含 `[slow]`：文本分片间延迟 1000ms，响应 AbortSignal
 * - 含 `[think]`：正文前输出 reasoning_delta 思考片段
 * - 含 `[maxtokens]`：输出部分正文后以 `max_tokens` 结束
 * - 含 `[empty]`：无正文直接以 `max_tokens` 结束（空输出）
 * - 含 `[tool]`：第一轮调用 read_file，工具结果后的第二轮输出 `tool done`
 * - 含 `[error]`：流中抛出 ProviderError（status 500）
 */
export function createFakeProvider(): Provider {
  return {
    name: 'dev-fake',
    stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent> {
      return streamFake(request, signal);
    },
  };
}

async function* streamFake(
  request: ChatRequest,
  signal: AbortSignal | undefined,
): AsyncGenerator<ProviderEvent> {
  throwIfAborted(signal);
  const lastMessage = request.messages[request.messages.length - 1];
  if (lastMessage !== undefined && lastMessage.role === 'user' && hasToolResult(lastMessage)) {
    yield { type: 'text_delta', text: 'tool done' };
    throwIfAborted(signal);
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
    throwIfAborted(signal);
    yield { type: 'finish', reason: 'stop' };
    return;
  }

  const input = lastMessage !== undefined ? extractUserInput(lastMessage) : '';
  if (input.includes('[error]')) {
    throw new ProviderError('fake provider error', { code: 'PROVIDER_ERROR', status: 500 });
  }
  if (input.includes('[tool]')) {
    yield {
      type: 'tool_call',
      call: {
        id: `call-${randomUUID()}`,
        name: 'read_file',
        input: { path: 'hello.txt', limit: 20 },
      },
    };
    throwIfAborted(signal);
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
    throwIfAborted(signal);
    yield { type: 'finish', reason: 'tool_calls' };
    return;
  }

  if (input.includes('[empty]')) {
    yield { type: 'finish', reason: 'max_tokens' };
    return;
  }
  if (input.includes('[maxtokens]')) {
    yield { type: 'text_delta', text: '截断正文' };
    throwIfAborted(signal);
    yield { type: 'finish', reason: 'max_tokens' };
    return;
  }

  const slow = input.includes('[slow]');
  if (input.includes('[think]')) {
    yield { type: 'reasoning_delta', text: '思考片段' };
    throwIfAborted(signal);
  }
  const chunks = ['echo: ', input.slice(0, 80), '\n'];
  for (let index = 0; index < chunks.length; index += 1) {
    if (index > 0 && slow) {
      await sleep(1000, signal);
    }
    throwIfAborted(signal);
    yield { type: 'text_delta', text: chunks[index] ?? '' };
  }
  throwIfAborted(signal);
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  throwIfAborted(signal);
  yield { type: 'finish', reason: 'stop' };
}
