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
import { parseSse } from './sse.ts';

export interface AnthropicProviderOptions {
  /** Anthropic Messages API 基础地址，例如 `https://api.anthropic.com/v1`。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 可注入自定义 fetch，便于测试；默认使用全局 `fetch`。 */
  fetch?: typeof fetch;
}

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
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
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: { output_tokens?: number };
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

  constructor(options: AnthropicProviderOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/messages`;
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
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(buildRequestBody(this.model, request)),
      signal,
    });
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
    let emittedToolCalls = 0;

    for await (const data of parseSse(response.body)) {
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
          usage = {
            inputTokens: eventUsage.input_tokens ?? 0,
            outputTokens: eventUsage.output_tokens ?? 0,
          };
        }
        continue;
      }
      if (event.type === 'message_delta') {
        if (typeof event.delta?.stop_reason === 'string') {
          finishReason = event.delta.stop_reason;
        }
        if (event.usage !== undefined) {
          usage = {
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: event.usage.output_tokens ?? usage?.outputTokens ?? 0,
          };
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
          yield { type: 'text_delta', text: block.text };
        }
        continue;
      }
      if (event.type === 'content_block_delta') {
        const index = event.index ?? 0;
        const delta = event.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
          yield { type: 'text_delta', text: delta.text };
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
    if (usage !== undefined) {
      yield { type: 'usage', usage };
    }
    yield { type: 'finish', reason: mapFinishReason(finishReason, emittedToolCalls > 0) };
  }
}

function buildRequestBody(model: string, request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    messages: toAnthropicMessages(request.messages),
  };
  if (request.system !== undefined && request.system !== '') {
    body.system = request.system;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map(toAnthropicTool);
  }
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

function toAnthropicMessages(messages: Message[]): Array<{ role: 'user' | 'assistant'; content: unknown[] }> {
  return messages.map((message) => ({
    role: message.role,
    content: message.content.map(toAnthropicContentBlock),
  }));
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
