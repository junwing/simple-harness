import { randomUUID } from 'node:crypto';
import { InMemorySession } from './session/index.ts';
import type { Session } from './session/index.ts';
import type { ToolRegistry } from './tools/registry.ts';
import { validateValue } from './tools/schema.ts';
import type {
  AgentEvent,
  ChatRequest,
  ContentBlock,
  Provider,
  ToolCall,
  ToolResult,
  Usage,
} from './types.ts';

/** 创建 Agent 的配置。 */
export interface AgentOptions {
  provider: Provider;
  tools?: ToolRegistry;
  system?: string;
  /** 单次 run 内模型调用次数上限，默认 16。 */
  maxSteps?: number;
  /** 默认使用新建的 InMemorySession。 */
  session?: Session;
  maxTokens?: number;
  temperature?: number;
}

/** Agent 运行入口。 */
export interface Agent {
  readonly session: Session;
  /**
   * 执行一次用户输入并流式产出事件。
   * 致命错误（Provider 异常、AbortSignal 取消等）会直接抛出。
   */
  run(input: string, options?: { signal?: AbortSignal }): AsyncIterable<AgentEvent>;
}

const DEFAULT_MAX_STEPS = 16;

interface StepOutput {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage | undefined;
}

class AgentRuntime implements Agent {
  readonly session: Session;
  private readonly provider: Provider;
  private readonly tools: ToolRegistry | undefined;
  private readonly system: string | undefined;
  private readonly maxSteps: number;
  private readonly maxTokens: number | undefined;
  private readonly temperature: number | undefined;

  constructor(options: AgentOptions) {
    this.provider = options.provider;
    this.tools = options.tools;
    this.system = options.system;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.session = options.session ?? new InMemorySession();
    this.maxTokens = options.maxTokens;
    this.temperature = options.temperature;
  }

  async *run(input: string, options?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent, void> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    this.session.append({ role: 'user', content: [{ type: 'text', text: input }] });
    yield { type: 'run_start', runId: randomUUID() };

    let totalUsage: Usage | undefined;

    for (let step = 1; step <= this.maxSteps; step += 1) {
      signal?.throwIfAborted();
      yield { type: 'step_start', step };

      const stepOutput = yield* this.streamModelTurn(signal);
      signal?.throwIfAborted();
      totalUsage = mergeUsage(totalUsage, stepOutput.usage);

      this.session.append({
        role: 'assistant',
        content: buildAssistantContent(stepOutput.text, stepOutput.toolCalls),
      });

      if (stepOutput.toolCalls.length === 0) {
        yield { type: 'step_end', step };
        yield finishEvent('completed', totalUsage);
        return;
      }

      const results: ToolResult[] = [];
      for (const call of stepOutput.toolCalls) {
        signal?.throwIfAborted();
        yield { type: 'tool_start', call };
        const result = await this.executeTool(call, signal);
        signal?.throwIfAborted();
        yield { type: 'tool_end', call, result };
        results.push(result);
      }

      this.session.append({
        role: 'user',
        content: results.map((result) => ({
          type: 'tool_result',
          toolUseId: result.callId,
          content: result.content,
          isError: result.isError,
        })),
      });

      yield { type: 'step_end', step };
    }

    yield finishEvent('max_steps', totalUsage);
  }

  private async *streamModelTurn(
    signal: AbortSignal | undefined,
  ): AsyncGenerator<AgentEvent, StepOutput> {
    let text = '';
    const toolCalls: ToolCall[] = [];
    let usage: Usage | undefined;

    for await (const event of this.provider.stream(this.buildRequest(), signal)) {
      signal?.throwIfAborted();
      if (event.type === 'text_delta') {
        text += event.text;
        yield { type: 'text_delta', text: event.text };
      } else if (event.type === 'tool_call') {
        toolCalls.push(event.call);
      } else if (event.type === 'usage') {
        usage = mergeUsage(usage, event.usage);
      }
    }

    return { text, toolCalls, usage };
  }

  private buildRequest(): ChatRequest {
    const request: ChatRequest = { messages: [...this.session.messages] };
    if (this.system !== undefined) {
      request.system = this.system;
    }
    if (this.tools !== undefined) {
      const specs = this.tools.list();
      if (specs.length > 0) {
        request.tools = specs;
      }
    }
    if (this.maxTokens !== undefined) {
      request.maxTokens = this.maxTokens;
    }
    if (this.temperature !== undefined) {
      request.temperature = this.temperature;
    }
    return request;
  }

  private async executeTool(call: ToolCall, signal: AbortSignal | undefined): Promise<ToolResult> {
    const tool = this.tools?.get(call.name);
    if (tool === undefined) {
      return { callId: call.id, content: `Tool "${call.name}" is not registered`, isError: true };
    }

    const validation = validateValue(tool.inputSchema, call.input);
    if (!validation.valid) {
      return {
        callId: call.id,
        content: `Invalid arguments for tool "${call.name}": ${validation.errors.join('; ')}`,
        isError: true,
      };
    }

    try {
      const output = await tool.execute(call.input, {
        sessionId: this.session.id,
        callId: call.id,
        signal,
      });
      return { callId: call.id, content: stringifyToolOutput(output), isError: false };
    } catch (error) {
      // 工具执行期间若已取消，应向上抛出 AbortError 而不是当作普通工具错误回填。
      signal?.throwIfAborted();
      return {
        callId: call.id,
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }
  }
}

/** 创建一个 Agent 实例。 */
export function createAgent(options: AgentOptions): Agent {
  return new AgentRuntime(options);
}

function buildAssistantContent(text: string, toolCalls: ToolCall[]): ContentBlock[] {
  const content: ContentBlock[] = [];
  if (text !== '') {
    content.push({ type: 'text', text });
  }
  for (const call of toolCalls) {
    content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
  }
  return content;
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === undefined) {
    return '';
  }
  return JSON.stringify(output) ?? String(output);
}

function mergeUsage(total: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (total === undefined) {
    return next;
  }
  if (next === undefined) {
    return total;
  }
  const merged: Usage = {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
  };
  const cacheRead = addOptional(total.cacheReadInputTokens, next.cacheReadInputTokens);
  if (cacheRead !== undefined) {
    merged.cacheReadInputTokens = cacheRead;
  }
  const cacheCreation = addOptional(total.cacheCreationInputTokens, next.cacheCreationInputTokens);
  if (cacheCreation !== undefined) {
    merged.cacheCreationInputTokens = cacheCreation;
  }
  return merged;
}

function addOptional(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  return (left ?? 0) + (right ?? 0);
}

function finishEvent(reason: 'completed' | 'max_steps', usage: Usage | undefined): AgentEvent {
  return usage === undefined ? { type: 'run_end', reason } : { type: 'run_end', reason, usage };
}
