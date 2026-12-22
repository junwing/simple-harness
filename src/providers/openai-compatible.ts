import { ProviderError } from '../errors.ts';
import type {
  ChatRequest,
  ContentBlock,
  Message,
  Provider,
  ProviderEvent,
  ToolCall,
  ToolSpec,
  Usage,
} from '../types.ts';

/** 构造 OpenAI 兼容 Provider 的配置。 */
export interface OpenAICompatibleProviderOptions {
  /** 兼容 OpenAI Chat Completions 的 API 基础地址，例如 `https://api.openai.com/v1`。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 可注入自定义 fetch，便于测试；默认使用全局 `fetch`。 */
  fetch?: typeof fetch;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string; code?: string; type?: string };
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * 通过 `fetch` 调用 OpenAI 兼容的 Chat Completions 流式接口。
 * 负责请求格式转换、SSE 解析与工具调用分片聚合。
 */
export class OpenAICompatibleProvider implements Provider {
  readonly name = 'openai-compatible';
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    signal?.throwIfAborted();

    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(buildRequestBody(this.model, request)),
      signal,
    });
    signal?.throwIfAborted();

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new ProviderError(
        `Model request failed (HTTP ${response.status})${detail === '' ? '' : `: ${detail}`}`,
        { code: 'PROVIDER_HTTP_ERROR', status: response.status },
      );
    }
    if (response.body === null) {
      throw new ProviderError('Model response has no body', { code: 'PROVIDER_EMPTY_RESPONSE' });
    }

    const pendingCalls = new Map<number, PendingToolCall>();
    let finishReason: string | null = null;
    let usage: Usage | undefined;

    for await (const data of parseSse(response.body)) {
      signal?.throwIfAborted();
      if (data === '[DONE]') {
        break;
      }

      const chunk = parseChunk(data);
      if (chunk.error !== undefined) {
        throw new ProviderError(`Model stream error: ${chunk.error.message ?? 'unknown error'}`, {
          code: 'PROVIDER_STREAM_ERROR',
        });
      }

      if (chunk.usage !== undefined && chunk.usage !== null) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        };
      }

      const choice = chunk.choices?.[0];
      if (choice === undefined) {
        continue;
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta;
      if (delta?.content !== undefined && delta.content !== null && delta.content !== '') {
        yield { type: 'text_delta', text: delta.content };
      }
      if (delta?.tool_calls !== undefined) {
        accumulateToolCalls(pendingCalls, delta.tool_calls);
      }
    }

    const calls = materializeToolCalls(pendingCalls);
    for (const call of calls) {
      yield { type: 'tool_call', call };
    }
    if (usage !== undefined) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: mapFinishReason(finishReason, calls.length > 0) };
  }
}

function buildRequestBody(model: string, request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: toOpenAIMessages(request.system, request.messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map(toOpenAITool);
  }
  if (request.maxTokens !== undefined) {
    body.max_tokens = request.maxTokens;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  return body;
}

function toOpenAITool(tool: ToolSpec): { type: 'function'; function: Record<string, unknown> } {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

function toOpenAIMessages(system: string | undefined, messages: Message[]): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];
  if (system !== undefined) {
    result.push({ role: 'system', content: system });
  }
  for (const message of messages) {
    if (message.role === 'assistant') {
      result.push(toAssistantMessage(message.content));
    } else {
      result.push(...toUserMessages(message.content));
    }
  }
  return result;
}

function toAssistantMessage(content: ContentBlock[]): OpenAIMessage {
  const toolCalls: OpenAIToolCall[] = [];
  for (const block of content) {
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input) },
      });
    }
  }

  const text = collectText(content);
  if (toolCalls.length === 0) {
    return { role: 'assistant', content: text };
  }
  // OpenAI 要求带 tool_calls 的 assistant 消息在无文本时把 content 设为 null。
  return { role: 'assistant', content: text === '' ? null : text, tool_calls: toolCalls };
}

function toUserMessages(content: ContentBlock[]): OpenAIMessage[] {
  const messages: OpenAIMessage[] = [];
  for (const block of content) {
    if (block.type === 'tool_result') {
      messages.push({ role: 'tool', tool_call_id: block.toolUseId, content: block.content });
    }
  }

  const text = collectText(content);
  if (text !== '' || messages.length === 0) {
    messages.push({ role: 'user', content: text });
  }
  return messages;
}

function collectText(content: ContentBlock[]): string {
  let text = '';
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text;
    }
  }
  return text;
}

function accumulateToolCalls(pending: Map<number, PendingToolCall>, deltas: OpenAIToolCallDelta[]): void {
  for (const delta of deltas) {
    const index = delta.index ?? 0;
    const existing = pending.get(index) ?? { id: '', name: '', arguments: '' };
    if (delta.id !== undefined && delta.id !== '') {
      existing.id = delta.id;
    }
    if (delta.function?.name !== undefined) {
      existing.name += delta.function.name;
    }
    if (delta.function?.arguments !== undefined) {
      existing.arguments += delta.function.arguments;
    }
    pending.set(index, existing);
  }
}

function materializeToolCalls(pending: Map<number, PendingToolCall>): ToolCall[] {
  return [...pending.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, pendingCall]) => {
      if (pendingCall.name === '') {
        throw new ProviderError('Tool call is missing a function name', {
          code: 'PROVIDER_STREAM_PARSE_ERROR',
        });
      }
      return {
        id: pendingCall.id === '' ? `call_${index}` : pendingCall.id,
        name: pendingCall.name,
        input: parseToolArguments(pendingCall.name, pendingCall.arguments),
      };
    });
}

function parseToolArguments(toolName: string, raw: string): Record<string, unknown> {
  if (raw.trim() === '') {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new ProviderError(`Invalid JSON arguments for tool "${toolName}"`, {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
      cause,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProviderError(`Arguments for tool "${toolName}" must be a JSON object`, {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
    });
  }
  return parsed as Record<string, unknown>;
}

function parseChunk(data: string): OpenAIStreamChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    throw new ProviderError('Failed to parse model response stream', {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
      cause,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProviderError('Model response stream chunk must be a JSON object', {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
    });
  }
  return parsed as OpenAIStreamChunk;
}

function mapFinishReason(
  reason: string | null,
  hasToolCalls: boolean,
): 'stop' | 'tool_calls' | 'max_tokens' {
  if (reason === 'length') {
    return 'max_tokens';
  }
  if (reason === 'tool_calls' || reason === 'function_call' || hasToolCalls) {
    return 'tool_calls';
  }
  return 'stop';
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).trim().slice(0, 500);
  } catch {
    return '';
  }
}

/** 解析 SSE 响应体，按事件产出 `data:` 负载；处理跨分片行、CRLF 与多行 data。 */
async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  function* dispatch(): Generator<string> {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join('\n');
    dataLines = [];
    yield payload;
  }

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }

      if (line === '') {
        yield* dispatch();
      } else if (line.startsWith('data:')) {
        let value = line.slice(5);
        if (value.startsWith(' ')) {
          value = value.slice(1);
        }
        dataLines.push(value);
      }
      newlineIndex = buffer.indexOf('\n');
    }
  }

  buffer += decoder.decode();
  if (buffer !== '') {
    let line = buffer;
    if (line.endsWith('\r')) {
      line = line.slice(0, -1);
    }
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      dataLines.push(value);
    }
  }
  yield* dispatch();
}
