import type { ResolvedMcpConfig, ResolvedMcpServerConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import type { ToolDefinition } from '../types.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import { McpClient } from './client.ts';
import { HttpTransport } from './http.ts';
import { errorMessage } from './protocol.ts';
import { StdioTransport } from './stdio.ts';
import type { McpToolCallResult, McpToolSpec, McpTransport } from './types.ts';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface McpManagerOptions {
  /** 非必需服务连接失败时的告警输出；默认输出到 console.warn。 */
  warn?: (message: string) => void;
  /** 注入给 HTTP 传输层的 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  /** 读取 headersEnv 指向的环境变量，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 是否信任项目配置中的 stdio 服务，默认 false。 */
  trustProject?: boolean;
}

/**
 * MCP 管理器：装配阶段按 enabled 连接服务、注册工具，
 * 并在退出时统一关闭连接。单个非必需服务失败只告警，不阻塞其他能力。
 */
export class McpManager {
  private readonly clients = new Map<string, McpClient>();
  private readonly warn: (message: string) => void;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly trustProject: boolean;

  constructor(options: McpManagerOptions = {}) {
    this.warn =
      options.warn ??
      ((message) => {
        console.warn(`[mcp] ${message}`);
      });
    this.fetchImpl = options.fetch;
    this.env = options.env ?? process.env;
    this.trustProject = options.trustProject ?? false;
  }

  async start(config: ResolvedMcpConfig, tools: ToolRegistry): Promise<void> {
    for (const [serverId, server] of Object.entries(config.servers)) {
      if (!server.enabled) {
        continue;
      }
      if (server.transport === 'stdio' && server.fromProject && !this.trustProject) {
        this.warn(
          `未信任项目配置，跳过启动 stdio MCP 服务 "${serverId}"（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
        );
        continue;
      }
      await this.connectServer(serverId, server, tools);
    }
  }

  async close(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
  }

  private async connectServer(
    serverId: string,
    server: ResolvedMcpServerConfig,
    tools: ToolRegistry,
  ): Promise<void> {
    const timeoutMs = server.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let client: McpClient | undefined;
    try {
      const connectedClient = new McpClient(this.createTransport(serverId, server));
      client = connectedClient;
      await connectedClient.initialize(timeoutMs);
      const mcpTools = await connectedClient.listTools(timeoutMs);
      const adapted = mcpTools.map((tool) =>
        adaptMcpTool(serverId, tool, connectedClient, timeoutMs),
      );
      assertNoToolConflicts(tools, adapted);
      for (const tool of adapted) {
        tools.register(tool);
      }
      this.clients.set(serverId, connectedClient);
    } catch (cause) {
      if (client !== undefined) {
        await client.close().catch(() => undefined);
      }
      if (server.required) {
        await this.close();
        throw new HarnessError(
          `必需的 MCP 服务 "${serverId}" 启动失败：${errorMessage(cause)}`,
          { code: 'MCP_SERVER_REQUIRED_FAILED', cause },
        );
      }
      this.warn(`MCP 服务 "${serverId}" 启动失败，已跳过：${errorMessage(cause)}`);
    }
  }

  private createTransport(serverId: string, server: ResolvedMcpServerConfig): McpTransport {
    if (server.transport === 'stdio') {
      if (server.command === undefined) {
        throw new HarnessError(`MCP 服务 "${serverId}" 缺少 command`, {
          code: 'MCP_CONFIG_INVALID',
        });
      }
      return new StdioTransport({
        command: server.command,
        args: server.args,
        env: server.env,
      });
    }
    if (server.url === undefined) {
      throw new HarnessError(`MCP 服务 "${serverId}" 缺少 url`, {
        code: 'MCP_CONFIG_INVALID',
      });
    }
    return new HttpTransport({
      url: server.url,
      headersEnv: server.headersEnv,
      env: this.env,
      ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
    });
  }
}

function assertNoToolConflicts(tools: ToolRegistry, adapted: ToolDefinition[]): void {
  for (const tool of adapted) {
    if (tools.get(tool.name) !== undefined) {
      throw new HarnessError(`Tool "${tool.name}" is already registered`, {
        code: 'TOOL_ALREADY_REGISTERED',
      });
    }
  }
}

function adaptMcpTool(
  serverId: string,
  tool: McpToolSpec,
  client: McpClient,
  timeoutMs: number,
): ToolDefinition {
  const fullName = `mcp__${serverId}__${tool.name}`;
  return {
    name: fullName,
    description: tool.description,
    inputSchema: tool.inputSchema,
    async execute(input) {
      const result = await client.callTool(tool.name, input as Record<string, unknown>, timeoutMs);
      const content = formatMcpContent(result);
      if (result.isError) {
        throw new HarnessError(content === '' ? `MCP 工具 "${fullName}" 执行失败` : content, {
          code: 'MCP_TOOL_ERROR',
        });
      }
      return content;
    },
  };
}

function formatMcpContent(result: McpToolCallResult): string {
  const parts: string[] = [];
  for (const block of result.content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      'type' in block &&
      (block as { type?: unknown }).type === 'text' &&
      'text' in block &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return parts.join('\n');
}
