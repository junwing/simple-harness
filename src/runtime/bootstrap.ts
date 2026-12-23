import { createAgent } from '../agent.ts';
import type { Agent } from '../agent.ts';
import type { ResolvedConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import { createDefaultProviderRegistry } from '../providers/registry.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { InMemorySession } from '../session.ts';
import type { Session } from '../session.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { Provider } from '../types.ts';

export interface CreateHarnessDeps {
  /** 可注入自定义 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  tools?: ToolRegistry;
  /** 可替换的 Provider 注册表；默认使用内置注册表。 */
  registry?: ProviderRegistry;
}

/** 根据已解析配置装配出的运行时对象。 */
export interface HarnessRuntime {
  agent: Agent;
  provider: Provider;
  session: Session;
}

/**
 * Composition Root：把只读的 `ResolvedConfig` 装配为 Provider、Session 与 Agent。
 * 配置模块不产生运行时副作用，所有对象创建集中在这里完成。
 */
export function createHarnessFromConfig(
  config: ResolvedConfig,
  deps: CreateHarnessDeps = {},
): HarnessRuntime {
  const registry = deps.registry ?? createDefaultProviderRegistry();
  const provider = registry.create(config.model, deps.fetch !== undefined ? { fetch: deps.fetch } : {});
  const session = createSession(config);
  const agent = createAgent({
    provider,
    session,
    ...(deps.tools !== undefined ? { tools: deps.tools } : {}),
    ...(config.agent.system !== undefined ? { system: config.agent.system } : {}),
    maxSteps: config.agent.maxSteps,
    ...(config.agent.maxTokens !== undefined ? { maxTokens: config.agent.maxTokens } : {}),
    ...(config.agent.temperature !== undefined ? { temperature: config.agent.temperature } : {}),
  });
  return { agent, provider, session };
}

function createSession(config: ResolvedConfig): Session {
  if (config.session.storage === 'memory') {
    return new InMemorySession();
  }
  // Resolve 阶段已拦截尚未启用的存储类型，这里保留兜底检查。
  throw new HarnessError(`不支持的会话存储：${String(config.session.storage)}`, {
    code: 'CONFIG_FEATURE_NOT_ENABLED',
  });
}
