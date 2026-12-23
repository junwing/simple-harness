import { createAgent } from '../agent.ts';
import type { Agent } from '../agent.ts';
import type { ResolvedConfig } from '../config/types.ts';
import { createDefaultProviderRegistry } from '../providers/registry.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { createSessionFactory } from '../session/index.ts';
import type { Session } from '../session/index.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { Provider } from '../types.ts';

export interface CreateHarnessDeps {
  /** 可注入自定义 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  tools?: ToolRegistry;
  /** 可替换的 Provider 注册表；默认使用内置注册表。 */
  registry?: ProviderRegistry;
  /** 续接已有会话时传入 id；不传则创建新会话（供后续 `--session` 使用）。 */
  sessionId?: string;
  /** 写入会话元数据的当前工作目录，默认 `process.cwd()`。 */
  cwd?: string;
  /** 会话回放告警输出，默认输出到 console.warn。 */
  warn?: (message: string) => void;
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
  const session = createSession(config, deps);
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

function createSession(config: ResolvedConfig, deps: CreateHarnessDeps): Session {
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
