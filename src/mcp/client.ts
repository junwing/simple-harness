import { HarnessError } from '../errors.ts';
import type { JsonSchema } from '../types.ts';
import { MCP_PROTOCOL_VERSION, isRecord } from './protocol.ts';
import type { McpToolCallResult, McpToolSpec, McpTransport } from './types.ts';

/** 最小 MCP 客户端：覆盖 initialize、tools/list、tools/call。 */
export class McpClient {
  private readonly transport: McpTransport;

  constructor(transport: McpTransport) {
    this.transport = transport;
  }

  async initialize(timeoutMs?: number): Promise<void> {
    await this.transport.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'harness', version: '0.1.0' },
      },
      timeoutMs,
    );
    await this.transport.notify('notifications/initialized', {}, timeoutMs);
  }

  async listTools(timeoutMs?: number): Promise<McpToolSpec[]> {
    const tools: McpToolSpec[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const params: Record<string, unknown> = cursor !== undefined ? { cursor } : {};
      const result = await this.transport.request('tools/list', params, timeoutMs);
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new HarnessError('MCP tools/list 响应格式无效', { code: 'MCP_PROTOCOL_ERROR' });
      }
      for (const entry of result.tools) {
        tools.push(parseMcpTool(entry, tools.length));
      }
      if (result.nextCursor === undefined || result.nextCursor === null) {
        return tools;
      }
      if (typeof result.nextCursor !== 'string' || result.nextCursor === '') {
        throw new HarnessError('MCP tools/list 响应 nextCursor 无效', { code: 'MCP_PROTOCOL_ERROR' });
      }
      // 防止服务端返回重复游标导致无限循环。
      if (seenCursors.has(result.nextCursor)) {
        throw new HarnessError(`MCP tools/list 返回重复的分页游标：${result.nextCursor}`, {
          code: 'MCP_PROTOCOL_ERROR',
        });
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
  }

  async callTool(
    name: string,
    input: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const result = await this.transport.request(
      'tools/call',
      { name, arguments: input },
      timeoutMs,
      signal,
    );
    if (!isRecord(result)) {
      throw new HarnessError('MCP tools/call 响应格式无效', { code: 'MCP_PROTOCOL_ERROR' });
    }
    const content = Array.isArray(result.content) ? result.content : [];
    return {
      content,
      isError: result.isError === true,
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
    };
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}

function parseMcpTool(entry: unknown, index: number): McpToolSpec {
  if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.trim() === '') {
    throw new HarnessError(`MCP tools/list 第 ${index + 1} 项缺少 name`, {
      code: 'MCP_PROTOCOL_ERROR',
    });
  }
  if (entry.inputSchema !== undefined && !isRecord(entry.inputSchema)) {
    throw new HarnessError(`MCP 工具 "${entry.name}" 的 inputSchema 必须是对象`, {
      code: 'MCP_PROTOCOL_ERROR',
    });
  }
  return {
    name: entry.name,
    description: typeof entry.description === 'string' ? entry.description : '',
    inputSchema: (entry.inputSchema ?? { type: 'object' }) as JsonSchema,
  };
}
