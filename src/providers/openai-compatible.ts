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
import { parseSse } from '../sse.ts';
import { fetchWithRetry, withIdleTimeout } from './retry.ts';

/** OpenAI 系推理模型不接受 `max_tokens`，需改用 `max_completion_tokens`。 */
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** 构造 OpenAI 兼容 Provider 的配置。 */
export interface OpenAICompatibleProviderOptions {
  /** 兼容 OpenAI Chat Completions 的 API 基础地址，例如 `https://api.openai.com/v1`。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 可注入自定义 fetch，便于测试；默认使用全局 `fetch`。 */
  fetch?: typeof fetch;
  /** 等待响应头超时（毫秒），默认 60000；<= 0 禁用。 */
  timeoutMs?: number;
  /** 429 / 5xx 与网络错误的最大重试次数，默认 2。 */
  maxRetries?: number;
  /** 指数退避的基础间隔（毫秒），默认 300。 */
  retryBaseDelayMs?: number;
  /** 流式响应相邻事件的空闲超时（毫秒），默认 60000；<= 0 禁用。 */
  streamIdleTimeoutMs?: number;
  /** 手动指定最大 token 字段名；默认按模型名推断。 */
  maxTokensField?: MaxTokensField;
  /** 附加到请求体顶层的自定义字段；核心字段随后写入，优先级更高。 */
  extraBody?: Record<string, unknown>;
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
      reasoning_content?: string | null;
      reasoning?: string | null;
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
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxTokensField: MaxTokensField;
  private readonly extraBody: Record<string, unknown> | undefined;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.maxTokensField = options.maxTokensField ?? inferMaxTokensField(options.model);
    this.extraBody = options.extraBody;
  }

  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    signal?.throwIfAborted();
    const streamAbort = new AbortController();
    const requestSignal =
      signal === undefined ? streamAbort.signal : AbortSignal.any([signal, streamAbort.signal]);

    const response = await fetchWithRetry(
      this.endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(
          buildRequestBody(this.model, request, this.maxTokensField, this.extraBody),
        ),
      },
      {
        fetchImpl: this.fetchImpl,
        signal: requestSignal,
        timeoutMs: this.timeoutMs,
        maxRetries: this.maxRetries,
        retryBaseDelayMs: this.retryBaseDelayMs,
      },
    );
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
    let textCount = 0;

    for await (const data of withIdleTimeout(parseSse(response.body), {
      idleTimeoutMs: this.streamIdleTimeoutMs,
      onTimeout: () => streamAbort.abort(),
    })) {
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
      // 思考内容走独立旁路事件；同一 chunk 同时含思考与正文时先思考后正文。
      const reasoningText = pickReasoningText(delta);
      if (reasoningText !== undefined) {
        yield { type: 'reasoning_delta', text: reasoningText };
      }
      if (delta?.content !== undefined && delta.content !== null && delta.content !== '') {
        textCount += 1;
        yield { type: 'text_delta', text: delta.content };
      }
      if (delta?.tool_calls !== undefined) {
        accumulateToolCalls(pendingCalls, delta.tool_calls);
      }
    }

    // 不完整流保护：无 finish_reason 且没有任何有效输出（思考不计入）时显式报错。
    const producedOutput = textCount > 0 || pendingCalls.size > 0;
    if (finishReason === null && !producedOutput) {
      throw new ProviderError('Model stream ended without finish_reason and produced no output', {
        code: 'PROVIDER_STREAM_INCOMPLETE',
      });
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

function pickReasoningText(
  delta: { reasoning_content?: string | null; reasoning?: string | null } | undefined,
): string | undefined {
  if (delta?.reasoning_content !== undefined && delta.reasoning_content !== null && delta.reasoning_content !== '') {
    return delta.reasoning_content;
  }
  if (delta?.reasoning !== undefined && delta.reasoning !== null && delta.reasoning !== '') {
    return delta.reasoning;
  }
  return undefined;
}

function inferMaxTokensField(model: string): MaxTokensField {
  return /^(o\d|gpt-5)/i.test(model) ? 'max_completion_tokens' : 'max_tokens';
}

function buildRequestBody(
  model: string,
  request: ChatRequest,
  maxTokensField: MaxTokensField,
  extraBody: Record<string, unknown> | undefined,
): Record<string, unknown> {
  // 先铺开 extraBody，再写核心字段，保证核心字段不被覆盖（配置校验已拦截保留键，此处为第二道防线）。
  const body: Record<string, unknown> = { ...(extraBody ?? {}) };
  body.model = model;
  body.messages = toOpenAIMessages(request.system, request.messages);
  body.stream = true;
  body.stream_options = { include_usage: true };
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map(toOpenAITool);
  }
  if (request.maxTokens !== undefined) {
    body[maxTokensField] = request.maxTokens;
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
