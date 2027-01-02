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

export interface AnthropicProviderOptions {
  /** Anthropic Messages API 基础地址，例如 `https://api.anthropic.com/v1`。 */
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
}

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 300;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
/** Anthropic 单次请求最多允许 4 个 cache_control 断点。 */
const MAX_CACHE_BREAKPOINTS = 4;

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  message?: { usage?: AnthropicUsage };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    text?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { message?: string; type?: string };
}

interface ToolBlockState {
  id: string;
  name: string;
  initialInput?: Record<string, unknown>;
  partialJson: string;
}

/**
 * 通过 `fetch` 调用 Anthropic Messages 流式接口。
 * 负责请求格式转换、SSE 事件解析与工具调用 input_json_delta 聚合。
 */
export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly streamIdleTimeoutMs: number;

  constructor(options: AnthropicProviderOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/messages`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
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
          'x-api-key': this.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(buildRequestBody(this.model, request)),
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
        `Anthropic request failed (HTTP ${response.status})${detail === '' ? '' : `: ${detail}`}`,
        { code: 'PROVIDER_HTTP_ERROR', status: response.status },
      );
    }
    if (response.body === null) {
      throw new ProviderError('Anthropic response has no body', { code: 'PROVIDER_EMPTY_RESPONSE' });
    }

    const pendingTools = new Map<number, ToolBlockState>();
    let finishReason: string | null = null;
    let usage: Usage | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens: number | undefined;
    let cacheCreationInputTokens: number | undefined;
    let emittedToolCalls = 0;
    let textCount = 0;

    for await (const data of withIdleTimeout(parseSse(response.body), {
      idleTimeoutMs: this.streamIdleTimeoutMs,
      onTimeout: () => streamAbort.abort(),
    })) {
      signal?.throwIfAborted();
      if (data.trim() === '' || data === '[DONE]') {
        continue;
      }
      const event = parseEvent(data);
      if (event.type === 'error') {
        throw new ProviderError(`Anthropic stream error: ${event.error?.message ?? 'unknown error'}`, {
          code: 'PROVIDER_STREAM_ERROR',
        });
      }
      if (event.type === 'message_start') {
        const eventUsage = event.message?.usage;
        if (eventUsage !== undefined) {
          const cacheRead = eventUsage.cache_read_input_tokens ?? 0;
          const cacheCreation = eventUsage.cache_creation_input_tokens ?? 0;
          // 总输入 token = 未缓存输入 + 缓存写入 + 缓存读取，避免缓存命中时低估上下文规模。
          inputTokens = (eventUsage.input_tokens ?? 0) + cacheCreation + cacheRead;
          outputTokens = eventUsage.output_tokens ?? 0;
          if (eventUsage.cache_read_input_tokens !== undefined) {
            cacheReadInputTokens = cacheRead;
          }
          if (eventUsage.cache_creation_input_tokens !== undefined) {
            cacheCreationInputTokens = cacheCreation;
          }
          usage = buildUsage(
            inputTokens,
            outputTokens,
            cacheReadInputTokens,
            cacheCreationInputTokens,
          );
        }
        continue;
      }
      if (event.type === 'message_delta') {
        if (typeof event.delta?.stop_reason === 'string') {
          finishReason = event.delta.stop_reason;
        }
        if (event.usage !== undefined) {
          outputTokens = event.usage.output_tokens ?? outputTokens;
          usage = buildUsage(
            inputTokens,
            outputTokens,
            cacheReadInputTokens,
            cacheCreationInputTokens,
          );
        }
        continue;
      }
      if (event.type === 'content_block_start') {
        const index = event.index ?? 0;
        const block = event.content_block;
        if (block?.type === 'tool_use') {
          pendingTools.set(index, {
            id: block.id === undefined || block.id === '' ? `call_${index}` : block.id,
            name: block.name ?? '',
            ...(block.input !== undefined && Object.keys(block.input).length > 0
              ? { initialInput: block.input }
              : {}),
            partialJson: '',
          });
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
          textCount += 1;
          yield { type: 'text_delta', text: block.text };
        }
        continue;
      }
      if (event.type === 'content_block_delta') {
        const index = event.index ?? 0;
        const delta = event.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
          textCount += 1;
          yield { type: 'text_delta', text: delta.text };
        } else if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking !== ''
        ) {
          yield { type: 'reasoning_delta', text: delta.thinking };
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const state = pendingTools.get(index);
          if (state === undefined) {
            throw new ProviderError('Unexpected input_json_delta for unknown content block', {
              code: 'PROVIDER_STREAM_PARSE_ERROR',
            });
          }
          state.partialJson += delta.partial_json;
        }
        continue;
      }
      if (event.type === 'content_block_stop') {
        const index = event.index ?? 0;
        const state = pendingTools.get(index);
        if (state !== undefined) {
          pendingTools.delete(index);
          yield { type: 'tool_call', call: materializeToolCall(state) };
          emittedToolCalls += 1;
        }
      }
    }

    for (const state of pendingTools.values()) {
      yield { type: 'tool_call', call: materializeToolCall(state) };
      emittedToolCalls += 1;
    }
    // 不完整流保护：思考不计入有效输出；无 stop_reason 且无正文/工具调用时显式报错。
    const producedOutput = textCount > 0 || emittedToolCalls > 0;
    if (finishReason === null && !producedOutput) {
      throw new ProviderError('Model stream ended without stop_reason and produced no output', {
        code: 'PROVIDER_STREAM_INCOMPLETE',
      });
    }
    if (usage !== undefined) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: mapFinishReason(finishReason, emittedToolCalls > 0) };
  }
}

function buildUsage(
  inputTokens: number,
  outputTokens: number,
  cacheReadInputTokens: number | undefined,
  cacheCreationInputTokens: number | undefined,
): Usage {
  const usage: Usage = { inputTokens, outputTokens };
  if (cacheReadInputTokens !== undefined) {
    usage.cacheReadInputTokens = cacheReadInputTokens;
  }
  if (cacheCreationInputTokens !== undefined) {
    usage.cacheCreationInputTokens = cacheCreationInputTokens;
  }
  return usage;
}

function buildRequestBody(model: string, request: ChatRequest): Record<string, unknown> {
  let breakpointsUsed = 0;
  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (request.system !== undefined && request.system !== '') {
    // Anthropic 只有显式 cache_control 才会做提示缓存；Agent 每步重发稳定前缀，收益最大。
    body.system = [
      { type: 'text', text: request.system, cache_control: { type: 'ephemeral' } },
    ];
    breakpointsUsed += 1;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    const tools = request.tools.map(toAnthropicTool);
    const lastTool = tools.at(-1);
    if (lastTool !== undefined) {
      tools[tools.length - 1] = { ...lastTool, cache_control: { type: 'ephemeral' } };
      breakpointsUsed += 1;
    }
    body.tools = tools;
  }
  // 前缀顺序为 tools → system → messages；把剩余断点打到最后几条 user 消息，
  // 让每步增长的消息历史也能复用上一步的缓存前缀。
  body.messages = toAnthropicMessages(
    request.messages,
    Math.max(0, MAX_CACHE_BREAKPOINTS - breakpointsUsed),
  );
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  return body;
}

function toAnthropicTool(tool: ToolSpec): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

function toAnthropicMessages(
  messages: Message[],
  cacheBreakpoints: number,
): Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> {
  const result = messages.map((message) => ({
    role: message.role,
    content: message.content.map(toAnthropicContentBlock),
  }));
  let remaining = cacheBreakpoints;
  for (let index = result.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = result[index];
    if (message === undefined || message.role !== 'user' || message.content.length === 0) {
      continue;
    }
    const lastIndex = message.content.length - 1;
    const lastBlock = message.content[lastIndex];
    if (lastBlock === undefined) {
      continue;
    }
    message.content[lastIndex] = { ...lastBlock, cache_control: { type: 'ephemeral' } };
    remaining -= 1;
  }
  return result;
}

function toAnthropicContentBlock(block: ContentBlock): Record<string, unknown> {
  if (block.type === 'text') {
    return { type: 'text', text: block.text };
  }
  if (block.type === 'tool_use') {
    return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
  }
  return {
    type: 'tool_result',
    tool_use_id: block.toolUseId,
    content: block.content,
    ...(block.isError !== undefined ? { is_error: block.isError } : {}),
  };
}

function materializeToolCall(state: ToolBlockState): ToolCall {
  if (state.name === '') {
    throw new ProviderError('Tool call is missing a name', {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
    });
  }
  return {
    id: state.id,
    name: state.name,
    input: parseToolInput(state),
  };
}

function parseToolInput(state: ToolBlockState): Record<string, unknown> {
  if (state.partialJson.trim() === '') {
    return state.initialInput ?? {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(state.partialJson);
  } catch (cause) {
    throw new ProviderError(`Invalid JSON arguments for tool "${state.name}"`, {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
      cause,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProviderError(`Arguments for tool "${state.name}" must be a JSON object`, {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
    });
  }
  return parsed as Record<string, unknown>;
}

function parseEvent(data: string): AnthropicStreamEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    throw new ProviderError('Failed to parse Anthropic response stream', {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
      cause,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProviderError('Anthropic stream event must be a JSON object', {
      code: 'PROVIDER_STREAM_PARSE_ERROR',
    });
  }
  return parsed as AnthropicStreamEvent;
}

function mapFinishReason(
  reason: string | null,
  hasToolCalls: boolean,
): 'stop' | 'tool_calls' | 'max_tokens' {
  if (reason === 'max_tokens') {
    return 'max_tokens';
  }
  if (reason === 'tool_use' || hasToolCalls) {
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
