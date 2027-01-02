import { createAgent } from '../agent.ts';
import type { Agent } from '../agent.ts';
import type { ResolvedConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import { McpManager } from '../mcp/index.ts';
import { FileMemoryStore } from '../memory/store.ts';
import { renderMemoryPrompt } from '../memory/prompt.ts';
import { createMemoryTools } from '../memory/tools.ts';
import type { MemoryScopeBinding } from '../memory/tools.ts';
import type { MemoryEntry } from '../memory/types.ts';
import { createDefaultProviderRegistry } from '../providers/registry.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { createSessionFactory } from '../session/index.ts';
import type { Session } from '../session/index.ts';
import { SkillRegistry } from '../skills/index.ts';
import type { SkillContributions } from '../skills/index.ts';
import { createBuiltinTools } from '../tools/builtin/index.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { Provider } from '../types.ts';

export interface CreateHarnessDeps {
  /** 可注入自定义 fetch，便于离线测试（同时传给 Provider 与 MCP HTTP）。 */
  fetch?: typeof fetch;
  tools?: ToolRegistry;
  /** 可替换的 Provider 注册表；默认使用内置注册表。 */
  registry?: ProviderRegistry;
  /** 续接已有会话时传入 id；不传则创建新会话（供后续 `--session` 使用）。 */
  sessionId?: string;
  /** 写入会话元数据的当前工作目录，默认 `process.cwd()`。 */
  cwd?: string;
  /** 读取 MCP headersEnv 指向的环境变量，默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 会话回放、Skills 扫描与 MCP 连接的告警输出，默认输出到 console.warn。 */
  warn?: (message: string) => void;
}

/** 根据已解析配置装配出的运行时对象。 */
export interface HarnessRuntime {
  agent: Agent;
  provider: Provider;
  session: Session;
  /** 关闭 MCP 连接等运行时资源；CLI 退出时调用，可重复调用。 */
  close(): Promise<void>;
}

/**
 * Composition Root：把只读的 `ResolvedConfig` 装配为 Provider、Session、工具与 Agent。
 * Skills 贡献提示词与工具，MCP 服务工具注册进 ToolRegistry；配置模块不产生运行时副作用。
 */
export async function createHarnessFromConfig(
  config: ResolvedConfig,
  deps: CreateHarnessDeps = {},
): Promise<HarnessRuntime> {
  const registry = deps.registry ?? createDefaultProviderRegistry();
  const provider = registry.create(config.model, deps.fetch !== undefined ? { fetch: deps.fetch } : {});
  const session = createSession(config, deps);
  const tools = deps.tools ?? new ToolRegistry();
  const builtinTools = config.tools.builtin;
  if (builtinTools.enabled) {
    const workspaceRoot = builtinTools.workspaceRoot ?? deps.cwd ?? process.cwd();
    const created = await createBuiltinTools({
      workspaceRoot,
      maxReadBytes: builtinTools.maxReadBytes,
      readDefaultLimit: builtinTools.readDefaultLimit,
      maxOutputBytes: builtinTools.maxOutputBytes,
      shell: {
        enabled: builtinTools.shell.enabled,
        timeoutMs: builtinTools.shell.timeoutMs,
        inheritEnv: builtinTools.shell.inheritEnv,
      },
    });
    for (const tool of created) {
      if (tools.get(tool.name) !== undefined) {
        throw new HarnessError(
          `内置工具 "${tool.name}" 与已注册工具同名，可通过 tools.builtin.enabled: false 禁用内置工具`,
          { code: 'TOOL_ALREADY_REGISTERED' },
        );
      }
      tools.register(tool);
    }
  }
  const memoryWarn = deps.warn ?? ((message: string) => { console.warn(`[memory] ${message}`); });
  let memoryState:
    | {
        scopes: { user: MemoryScopeBinding; project: MemoryScopeBinding };
        storeList: FileMemoryStore[];
      }
    | undefined;
  if (config.memory.enabled) {
    const userStore = new FileMemoryStore({
      scope: 'user',
      dir: config.memory.user.dir,
      maxEntryBytes: config.memory.maxEntryBytes,
      maxEntries: config.memory.maxEntries,
      warn: memoryWarn,
    });
    let projectBinding: MemoryScopeBinding;
    if (!config.trustProject) {
      // 未信任时恒为 untrusted（即使 project.enabled === false），保留信任指引。
      memoryWarn(
        `[MEMORY_UNTRUSTED_PROJECT_SKIPPED] 未信任项目记忆目录，跳过加载与写入：${config.memory.project.dir}（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
      );
      projectBinding = { reason: 'untrusted' };
    } else if (!config.memory.project.enabled) {
      projectBinding = { reason: 'disabled' };
    } else {
      projectBinding = {
        store: new FileMemoryStore({
          scope: 'project',
          dir: config.memory.project.dir,
          projectRoot: config.projectRoot,
          maxEntryBytes: config.memory.maxEntryBytes,
          maxEntries: config.memory.maxEntries,
          warn: memoryWarn,
        }),
      };
    }
    const scopes: { user: MemoryScopeBinding; project: MemoryScopeBinding } = {
      user: { store: userStore },
      project: projectBinding,
    };
    const memoryTools = createMemoryTools({
      scopes,
      config: config.memory,
    });
    // 记忆工具必须在建立 MCP 暂存快照之前注册，保证同名冲突走统一判定。
    for (const tool of memoryTools) {
      tools.register(tool);
    }
    memoryState = {
      scopes,
      storeList: [scopes.user, scopes.project].flatMap((binding) =>
        'store' in binding ? [binding.store] : [],
      ),
    };
  }

  const warnOption = deps.warn !== undefined ? { warn: deps.warn } : {};

  const mcpManager = new McpManager({
    ...warnOption,
    ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    env: deps.env ?? process.env,
    trustProject: config.trustProject,
  });

  // Skills 与 MCP 连接并行；MCP 工具先写入暂存注册表，保持「Skills 在前、MCP 按配置顺序」的稳定注册顺序。
  const mcpTools = new ToolRegistry();
  const existingToolNames = new Set<string>();
  for (const spec of tools.list()) {
    const existing = tools.get(spec.name);
    if (existing !== undefined) {
      existingToolNames.add(spec.name);
      mcpTools.register(existing);
    }
  }

  const memoryStoreList = memoryState?.storeList ?? [];
  let skillContributions: SkillContributions;
  try {
    const loaded = await Promise.all([
      ...memoryStoreList.map((store) => store.load()),
      new SkillRegistry(warnOption).load(config.skills),
      mcpManager.start(config.mcp, mcpTools),
    ]);
    skillContributions = loaded[memoryStoreList.length] as SkillContributions;
  } catch (error) {
    await mcpManager.close();
    throw error;
  }

  try {
    for (const tool of skillContributions.tools) {
      tools.register(tool);
    }
    for (const spec of mcpTools.list()) {
      if (existingToolNames.has(spec.name)) {
        continue;
      }
      const tool = mcpTools.get(spec.name);
      if (tool !== undefined) {
        tools.register(tool);
      }
    }
  } catch (error) {
    await mcpManager.close();
    throw error;
  }

  const baseSystem = config.agent.system;
  const skillsPrompt = skillContributions.systemPrompt;
  let systemOption: { system: string | (() => string | undefined) } | Record<string, never>;
  if (config.memory.enabled) {
    let lastTruncationSignature: string | undefined;
    systemOption = {
      system: () => {
        const rendered = renderMemoryPrompt(
          collectMemoryEntries(memoryStoreList),
          config.memory.indexMaxBytes,
        );
        if (rendered.truncated) {
          if (lastTruncationSignature !== rendered.signature) {
            lastTruncationSignature = rendered.signature;
            memoryWarn(
              `[MEMORY_INDEX_TRUNCATED] 记忆索引超过 memory.indexMaxBytes=${config.memory.indexMaxBytes} 字节预算，部分条目未展示`,
            );
          }
        } else {
          lastTruncationSignature = undefined;
        }
        return combineSystemPrompt(baseSystem, rendered.prompt, skillsPrompt);
      },
    };
  } else {
    const staticSystem = combineSystemPrompt(baseSystem, skillsPrompt);
    systemOption = staticSystem !== undefined ? { system: staticSystem } : {};
  }
  const agent = createAgent({
    provider,
    session,
    tools,
    ...systemOption,
    maxSteps: config.agent.maxSteps,
    ...(config.agent.maxTokens !== undefined ? { maxTokens: config.agent.maxTokens } : {}),
    ...(config.agent.temperature !== undefined ? { temperature: config.agent.temperature } : {}),
    thinking: {
      persist: config.agent.thinking.persist,
      maxBytes: config.agent.thinking.maxBytes,
    },
    continuation: {
      enabled: config.agent.continuation.enabled,
      maxCount: config.agent.continuation.maxCount,
    },
    resultOffload: {
      dir: config.tools.results.dir,
      thresholdBytes: config.tools.results.offloadThresholdBytes,
      previewBytes: config.tools.results.previewBytes,
      projectRoot: config.projectRoot,
    },
  });

  let closed = false;
  return {
    agent,
    provider,
    session,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await mcpManager.close();
    },
  };
}

function collectMemoryEntries(stores: readonly FileMemoryStore[]): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  for (const store of stores) {
    if (!store.available) {
      continue;
    }
    entries.push(...store.listActive());
  }
  return entries;
}

function combineSystemPrompt(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined && part.trim() !== '');
  return present.length === 0 ? undefined : present.join('\n\n');
}

function createSession(config: ResolvedConfig, deps: CreateHarnessDeps): Session {
  if (deps.sessionId !== undefined && config.session.storage === 'memory') {
    const warn = deps.warn ?? ((message: string) => { console.warn(`[session] ${message}`); });
    warn(`session.storage 为 memory，sessionId "${deps.sessionId}" 仅作为内存会话标识，无法续接历史`);
  }
  const factory = createSessionFactory({
    storage: config.session.storage,
    dir: config.session.dir,
    meta: {
      model: config.model.model,
      ...(config.profile !== undefined ? { profile: config.profile } : {}),
      cwd: deps.cwd ?? process.cwd(),
    },
    ...(deps.warn !== undefined ? { warn: deps.warn } : {}),
  });
  return factory.open(deps.sessionId !== undefined ? { id: deps.sessionId } : undefined);
}
