import { randomUUID } from 'node:crypto';
import { InMemorySession } from './session/index.ts';
import type { Session } from './session/index.ts';
import type { ToolRegistry } from './tools/registry.ts';
import { coerceToolArguments, validateValue } from './tools/schema.ts';
import type { ValidationResult } from './tools/schema.ts';
import type {
  AgentEvent,
  ChatRequest,
  ContentBlock,
  Message,
  Provider,
  ToolCall,
  ToolResult,
  Usage,
} from './types.ts';

/** 创建 Agent 的配置。 */
export interface AgentOptions {
  provider: Provider;
  tools?: ToolRegistry;
  /** 静态字符串，或每次构建模型请求时重新求值的 getter（返回 undefined 时不传 system）。 */
  system?: string | (() => string | undefined);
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
  private readonly system: string | (() => string | undefined) | undefined;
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
      // 在写入会话与产出事件前统一归一化，保证记录下来的入参与实际执行一致。
      const toolCalls = this.normalizeToolCalls(stepOutput.toolCalls);

      this.session.append({
        role: 'assistant',
        content: buildAssistantContent(stepOutput.text, toolCalls),
      });

      if (toolCalls.length === 0) {
        yield { type: 'step_end', step };
        yield finishEvent('completed', totalUsage);
        return;
      }

      const results: ToolResult[] = [];
      try {
        for (const call of toolCalls) {
          signal?.throwIfAborted();
          yield { type: 'tool_start', call };
          const result = await this.executeTool(call, signal);
          signal?.throwIfAborted();
          yield { type: 'tool_end', call, result };
          results.push(result);
        }
      } catch (error) {
        if (signal?.aborted !== true) {
          throw error;
        }
        // 取消发生在工具执行期间：为尚未回填的工具补 isError 结果，避免会话留下悬空 tool_use。
        for (const call of toolCalls.slice(results.length)) {
          results.push({ callId: call.id, content: 'Tool call cancelled', isError: true });
        }
        this.session.append({ role: 'user', content: toToolResultBlocks(results) });
        throw error;
      }

      this.session.append({ role: 'user', content: toToolResultBlocks(results) });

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
    // 修复历史中未配对的 tool_use（例如进程被强杀后回放的会话），避免下一次请求被模型端 400 拒绝。
    const request: ChatRequest = { messages: repairToolUsePairs(this.session.messages) };
    // 每次构建请求时求值，支持动态 system（如实时渲染的记忆索引卡）。
    const system = typeof this.system === 'function' ? this.system() : this.system;
    if (system !== undefined) {
      request.system = system;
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

  /**
   * 部分模型会把数字 / 布尔参数序列化为字符串（如 {"offset": "201"}、{"overwrite": "true"}），
   * 按工具 schema 归一化后用于会话记录、事件与实际执行；工具可通过 coerceArguments: false 关闭。
   */
  private normalizeToolCalls(calls: readonly ToolCall[]): ToolCall[] {
    return calls.map((call) => {
      const tool = this.tools?.get(call.name);
      if (tool === undefined || tool.coerceArguments === false) {
        return call;
      }
      try {
        const input = coerceToolArguments(tool.inputSchema, call.input);
        return input === call.input ? call : { ...call, input };
      } catch {
        // schema 形态异常时保持原始入参，交给 executeTool 的校验异常处理。
        return call;
      }
    });
  }

  private async executeTool(call: ToolCall, signal: AbortSignal | undefined): Promise<ToolResult> {
    signal?.throwIfAborted();
    const tool = this.tools?.get(call.name);
    if (tool === undefined) {
      return { callId: call.id, content: `Tool "${call.name}" is not registered`, isError: true };
    }

    const input = call.input;
    let validation: ValidationResult;
    try {
      validation = validateValue(tool.inputSchema, input);
    } catch (error) {
      // 外部 schema 形态异常不应中断整轮 run，按工具错误回填让模型可继续。
      return {
        callId: call.id,
        content: `Invalid schema for tool "${call.name}": ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
    if (!validation.valid) {
      return {
        callId: call.id,
        content: `Invalid arguments for tool "${call.name}": ${validation.errors.join('; ')}`,
        isError: true,
      };
    }

    try {
      const output = await tool.execute(input, {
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

function toToolResultBlocks(results: ToolResult[]): ContentBlock[] {
  return results.map((result) => ({
    type: 'tool_result',
    toolUseId: result.callId,
    content: result.content,
    isError: result.isError,
  }));
}

/**
 * 为历史中每个 tool_use 找到紧邻的 tool_result；缺失时为该消息补一条 isError 结果，
 * 仅用于构造请求，不修改会话历史。
 */
function repairToolUsePairs(messages: readonly Message[]): Message[] {
  const repaired: Message[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }
    repaired.push(message);
    if (message.role !== 'assistant') {
      continue;
    }
    const toolUseIds = message.content
      .filter((block) => block.type === 'tool_use')
      .map((block) => block.id);
    if (toolUseIds.length === 0) {
      continue;
    }
    const next = messages[index + 1];
    const answered = new Set<string>();
    if (next?.role === 'user') {
      for (const block of next.content) {
        if (block.type === 'tool_result') {
          answered.add(block.toolUseId);
        }
      }
    }
    const missing = toolUseIds.filter((id) => !answered.has(id));
    if (missing.length === 0) {
      continue;
    }
    const synthetic: ContentBlock[] = missing.map((id) => ({
      type: 'tool_result',
      toolUseId: id,
      content: 'Tool call has no recorded result (interrupted)',
      isError: true,
    }));
    if (next?.role === 'user') {
      // tool_result 需排在同条 user 消息最前，兼容 Anthropic 对块顺序的要求。
      repaired.push({ role: 'user', content: [...synthetic, ...next.content] });
      index += 1;
    } else {
      repaired.push({ role: 'user', content: synthetic });
    }
  }
  return repaired;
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
