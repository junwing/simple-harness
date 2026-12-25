import type { JsonSchema } from '../types.ts';

/** MCP tools/list 返回的工具描述。 */
export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** MCP tools/call 的规范化结果。 */
export interface McpToolCallResult {
  content: unknown[];
  isError: boolean;
  structuredContent?: unknown;
}

/** 传输层抽象：stdio 与 HTTP 都实现同一套请求 / 通知 / 关闭接口。 */
export interface McpTransport {
  /** 发送 JSON-RPC 请求并返回 `result`；错误响应统一抛出 `HarnessError`。 */
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}
