import type { ResolvedModelConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import type { Provider } from '../types.ts';
import { AnthropicProvider } from './anthropic.ts';
import { OpenAICompatibleProvider } from './openai-compatible.ts';

export interface ProviderFactoryDeps {
  /** 可注入自定义 fetch，便于离线测试。 */
  fetch?: typeof fetch;
}

/** 某个 Provider 类型的创建工厂。 */
export interface ProviderFactory {
  create(model: ResolvedModelConfig, deps?: ProviderFactoryDeps): Provider;
}

/**
 * Provider 注册表：按配置中的 `type` 创建 Provider。
 * 新增模型服务只需注册新的 type，核心 Agent 不依赖具体实现。
 */
export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>();

  /** 注册工厂；同一 type 重复注册时抛出 `HarnessError`。 */
  register(type: string, factory: ProviderFactory): void {
    if (this.factories.has(type)) {
      throw new HarnessError(`Provider type "${type}" is already registered`, {
        code: 'PROVIDER_ALREADY_REGISTERED',
      });
    }
    this.factories.set(type, factory);
  }

  has(type: string): boolean {
    return this.factories.has(type);
  }

  get(type: string): ProviderFactory | undefined {
    return this.factories.get(type);
  }

  /** 按插入顺序返回已注册的 Provider 类型。 */
  types(): string[] {
    return [...this.factories.keys()];
  }

  /** 按模型定义中的 type 创建 Provider；类型未注册时抛出 `CONFIG_PROVIDER_NOT_FOUND`。 */
  create(model: ResolvedModelConfig, deps?: ProviderFactoryDeps): Provider {
    const factory = this.factories.get(model.type);
    if (factory === undefined) {
      const available = [...this.factories.keys()].join('、') || '（无）';
      throw new HarnessError(`Provider type "${model.type}" 未注册（可用：${available}）`, {
        code: 'CONFIG_PROVIDER_NOT_FOUND',
      });
    }
    return factory.create(model, deps);
  }
}

/** 创建内置 Provider 注册表：`openai-compatible` 与 `anthropic`。 */
export function createDefaultProviderRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  const commonOptions = (model: ResolvedModelConfig, deps?: ProviderFactoryDeps) => ({
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
    model: model.model,
    ...(deps?.fetch !== undefined ? { fetch: deps.fetch } : {}),
    ...(model.timeoutMs !== undefined ? { timeoutMs: model.timeoutMs } : {}),
    ...(model.maxRetries !== undefined ? { maxRetries: model.maxRetries } : {}),
    ...(model.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: model.retryBaseDelayMs } : {}),
    ...(model.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: model.streamIdleTimeoutMs }
      : {}),
  });
  registry.register('openai-compatible', {
    create: (model, deps) =>
      new OpenAICompatibleProvider({
        ...commonOptions(model, deps),
        ...(model.maxTokensField !== undefined ? { maxTokensField: model.maxTokensField } : {}),
        ...(model.extraBody !== undefined ? { extraBody: model.extraBody } : {}),
      }),
  });
  registry.register('anthropic', {
    create: (model, deps) => new AnthropicProvider(commonOptions(model, deps)),
  });
  return registry;
}
