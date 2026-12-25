import type { ResolvedMcpConfig, ResolvedMcpServerConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import type { ToolDefinition } from '../types.ts';
import { ToolRegistry, isValidToolName } from '../tools/registry.ts';
import { validateSchema } from '../tools/schema.ts';
import { McpClient } from './client.ts';
import { HttpTransport } from './http.ts';
import { errorMessage } from './protocol.ts';
import { StdioTransport } from './stdio.ts';
import type { McpToolCallResult, McpToolSpec, McpTransport } from './types.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface McpManagerOptions {
  /** 非必需服务连接失败时的告警输出；默认输出到 console.warn。 */
  warn?: (message: string) => void;
  /** 注入给 HTTP 传输层的 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  /** 读取 headersEnv 指向的环境变量，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 是否信任项目配置中的 MCP 服务（stdio 与 http），默认 false。 */
  trustProject?: boolean;
}

interface ConnectionResult {
  serverId: string;
  server: ResolvedMcpServerConfig;
  client?: McpClient;
  tools?: ToolDefinition[];
  error?: unknown;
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
  private closed = false;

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
    const targets: Array<[string, ResolvedMcpServerConfig]> = [];
    for (const [serverId, server] of Object.entries(config.servers)) {
      if (!server.enabled) {
        continue;
      }
      // 项目层能改变子进程命令、网络目的地与请求头来源，stdio 与 http 都需显式信任。
      if (server.fromProject && !this.trustProject) {
        this.warn(
          `未信任项目配置，跳过启动 ${server.transport} MCP 服务 "${serverId}"（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
        );
        continue;
      }
      if (!SERVER_ID_PATTERN.test(serverId)) {
        this.warn(
          `MCP 服务 id "${serverId}" 不合法（仅允许字母、数字、下划线与连字符），已跳过`,
        );
        continue;
      }
      targets.push([serverId, server]);
    }

    // 各服务连接并发进行，缩短启动耗时；工具注册仍在下方按配置顺序执行。
    const results = await Promise.all(
      targets.map(([serverId, server]) => this.connectServer(serverId, server)),
    );
    if (this.closed) {
      // 连接期间已被外部 close（例如 Skills 加载失败触发清理），补关刚建立的连接。
      await Promise.allSettled(
        results.flatMap((result) => (result.client !== undefined ? [result.client.close()] : [])),
      );
      return;
    }
    for (const result of results) {
      if (result.client !== undefined) {
        this.clients.set(result.serverId, result.client);
      }
    }

    for (const result of results) {
      if (result.error === undefined) {
        continue;
      }
      if (result.server.required) {
        await this.close();
        throw new HarnessError(
          `必需的 MCP 服务 "${result.serverId}" 启动失败：${errorMessage(result.error)}`,
          { code: 'MCP_SERVER_REQUIRED_FAILED', cause: result.error },
        );
      }
      this.warn(
        `MCP 服务 "${result.serverId}" 启动失败，已跳过：${errorMessage(result.error)}`,
      );
    }

    for (const result of results) {
      if (result.error !== undefined || result.client === undefined) {
        continue;
      }
      if (this.closed) {
        await result.client.close().catch(() => undefined);
        continue;
      }
      await this.registerTools(result.serverId, result.server, result.client, result.tools ?? [], tools);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.close()));
  }

  private async registerTools(
    serverId: string,
    server: ResolvedMcpServerConfig,
    client: McpClient,
    adapted: ToolDefinition[],
    tools: ToolRegistry,
  ): Promise<void> {
    try {
      assertNoToolConflicts(tools, adapted);
      for (const tool of adapted) {
        tools.register(tool);
      }
    } catch (cause) {
      this.clients.delete(serverId);
      await client.close().catch(() => undefined);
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

  private async connectServer(
    serverId: string,
    server: ResolvedMcpServerConfig,
  ): Promise<ConnectionResult> {
    const timeoutMs = server.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let client: McpClient | undefined;
    try {
      const connectedClient = new McpClient(this.createTransport(serverId, server));
      client = connectedClient;
      await connectedClient.initialize(timeoutMs);
      const mcpTools = await connectedClient.listTools(timeoutMs);
      const adapted: ToolDefinition[] = [];
      for (const tool of mcpTools) {
        const toolDefinition = adaptMcpTool(serverId, tool, connectedClient, timeoutMs);
        if (!isValidToolName(toolDefinition.name)) {
          this.warn(
            `MCP 工具名 "${toolDefinition.name}" 不符合模型要求（仅允许 1-64 位字母、数字、下划线与连字符），已跳过`,
          );
          continue;
        }
        const schemaErrors = validateSchema(tool.inputSchema);
        if (schemaErrors.length > 0) {
          this.warn(
            `MCP 工具 "${toolDefinition.name}" 的 inputSchema 无效（${schemaErrors[0]}），已跳过`,
          );
          continue;
        }
        adapted.push(toolDefinition);
      }
      return { serverId, server, client: connectedClient, tools: adapted };
    } catch (error) {
      if (client !== undefined) {
        await client.close().catch(() => undefined);
      }
      return { serverId, server, error };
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
        ...(server.inheritEnv !== undefined ? { inheritEnv: server.inheritEnv } : {}),
        warn: this.warn,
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
    async execute(input, context) {
      const result = await client.callTool(
        tool.name,
        input as Record<string, unknown>,
        timeoutMs,
        context.signal,
      );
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
