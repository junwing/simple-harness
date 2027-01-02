/**
 * 核心类型定义。本模块不依赖仓库内其他模块。
 */

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

/** 会话中的一条消息；system prompt 通过 `ChatRequest.system` 单独传递。 */
export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

/** 校验器支持的 JSON Schema 类型。 */
export type SchemaType = 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null';

/** 工具参数使用的 JSON Schema 子集；子 schema 允许布尔值（true 不约束、false 恒拒绝）。 */
export type JsonSchema = {
  /** 单个类型或类型数组（如 `['string', 'null']`）。 */
  type?: SchemaType | SchemaType[];
  description?: string;
  properties?: Record<string, JsonSchema | boolean>;
  required?: string[];
  items?: JsonSchema | boolean;
  /** 数组元素个数上限。 */
  maxItems?: number;
  enum?: unknown[];
  /** 值匹配任一子 schema 即可。 */
  anyOf?: (JsonSchema | boolean)[];
  /** 值必须与给定字面量深度相等。 */
  const?: unknown;
  /** 本地引用（如 `#/$defs/Filter`），从根 schema 的 $defs / definitions 解析。 */
  $ref?: string;
  $defs?: Record<string, JsonSchema | boolean>;
  definitions?: Record<string, JsonSchema | boolean>;
  /** 额外属性策略：false 拒绝未声明属性，或按给定 schema 校验。 */
  additionalProperties?: boolean | JsonSchema;
  allOf?: (JsonSchema | boolean)[];
  oneOf?: (JsonSchema | boolean)[];
  not?: JsonSchema | boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

/** 提供给模型和注册表的工具描述。 */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** 工具执行时的运行时上下文。 */
export interface ToolContext {
  sessionId: string;
  callId: string;
  signal?: AbortSignal;
}

/** 可注册到 `ToolRegistry` 的工具定义。 */
export interface ToolDefinition<Input = unknown, Output = unknown> extends ToolSpec {
  /** 是否在参数校验前按 schema 归一化模型传入的标量字符串；默认 true，设为 false 可保持严格类型语义。 */
  coerceArguments?: boolean;
  execute(input: Input, context: ToolContext): Promise<Output> | Output;
}

/** 模型返回的一次完整工具调用。 */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** 一次工具调用的执行结果。 */
export interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

export interface Usage {
  /** 总输入 token（含缓存读取与缓存写入）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中提示缓存的输入 token（Anthropic cache_read_input_tokens 等）。 */
  cacheReadInputTokens?: number;
  /** 写入提示缓存的输入 token（Anthropic cache_creation_input_tokens 等）。 */
  cacheCreationInputTokens?: number;
}

/** 传给 Provider 的一次模型请求。 */
export interface ChatRequest {
  system?: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens?: number;
  temperature?: number;
}

/** Provider 流式输出的规范化事件。 */
export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'max_tokens' };

export interface Provider {
  readonly name: string;
  stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}

/** Agent 运行过程中对外发出的事件。 */
export type AgentEvent =
  | { type: 'run_start'; runId: string }
  | { type: 'step_start'; step: number }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult }
  | { type: 'step_end'; step: number }
  | { type: 'run_end'; reason: 'completed' | 'max_steps' | 'max_tokens' | 'empty_output'; usage?: Usage };
