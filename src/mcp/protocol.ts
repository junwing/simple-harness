import { HarnessError } from '../errors.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** 从 JSON-RPC 响应信封中提取 result；错误信封统一转为 `HarnessError`。 */
export function extractJsonRpcResult(message: unknown, expectedId?: number): unknown {
  if (!isRecord(message)) {
    throw new HarnessError('MCP 响应必须是 JSON 对象', { code: 'MCP_PROTOCOL_ERROR' });
  }
  if (expectedId !== undefined && message.id !== expectedId) {
    throw new HarnessError(
      `MCP 响应 id 不匹配：期望 ${expectedId}，实际 ${String(message.id)}`,
      { code: 'MCP_PROTOCOL_ERROR' },
    );
  }
  if (message.error !== undefined) {
    const error = message.error;
    if (isRecord(error)) {
      const code = typeof error.code === 'number' ? error.code : undefined;
      const detail = typeof error.message === 'string' ? error.message : JSON.stringify(error);
      throw new HarnessError(`MCP 错误${code !== undefined ? ` ${code}` : ''}：${detail}`, {
        code: 'MCP_RPC_ERROR',
      });
    }
    throw new HarnessError(`MCP 错误：${JSON.stringify(error)}`, { code: 'MCP_RPC_ERROR' });
  }
  return message.result;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
