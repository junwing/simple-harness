import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createDefaultProviderRegistry, createHarnessFromConfig, loadHarnessConfig } from 'learn-agent';
import type { ResolvedConfig } from 'learn-agent';
import { isValidUserId } from './auth/users.ts';
import { createFakeProvider } from './dev/fake-provider.ts';
import type { WebEnv } from './env.ts';
import type { Logger } from './ops/logger.ts';
import { sanitizeField } from './ops/sanitize.ts';

/**
 * 加载显式基准配置：固定 trustProject=false，缺失 WEB_HARNESS_CONFIG 或存在
 * HARNESS_CONFIG / HARNESS_TRUST_PROJECT 时拒绝启动。
 */
export function loadBaseConfig(
  env: WebEnv,
  processEnv: NodeJS.ProcessEnv = process.env,
): ResolvedConfig {
  const config = loadHarnessConfig({
    configPath: env.harnessConfig,
    cwd: env.workspaceRoot,
    env: processEnv,
    ...(env.harnessProfile !== undefined ? { profile: env.harnessProfile } : {}),
    trustProject: false,
  });
  if (typeof config.model?.model !== 'string' || config.model.model.trim() === '') {
    throw new Error('基准配置缺少已解析的模型定义');
  }
  if (!(config.agent.maxSteps >= 1)) {
    throw new Error('基准配置 agent.maxSteps 必须 >= 1');
  }
  return config;
}

/** 按用户派生作用域配置：强制文件会话、用户工作区与关闭 Shell，不修改冻结的基准配置。 */
export function scopeConfig(
  base: ResolvedConfig,
  userId: string,
  workspaceDir: string,
  sessionDir: string,
): ResolvedConfig {
  if (!isValidUserId(userId)) {
    throw new Error(`无效的用户 id：${userId}`);
  }
  return {
    ...base,
    session: { ...base.session, storage: 'file', dir: sessionDir },
    tools: {
      ...base.tools,
      builtin: {
        ...base.tools.builtin,
        // 保留基准配置的 tools.builtin.enabled；敏感环境可在基准配置整体关闭内置工具
        workspaceRoot: workspaceDir,
        shell: { ...base.tools.builtin.shell, enabled: false },
      },
    },
  };
}

function ensureInsideRoot(root: string, child: string): string {
  const resolvedRoot = realpathSync(root);
  const resolvedChild = realpathSync(child);
  if (resolvedChild !== resolvedRoot && !resolvedChild.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('目录越出用户根目录（疑似符号链接逃逸）');
  }
  return resolvedChild;
}

export interface UserDirectories {
  workspaceDir: string;
  sessionDir: string;
}

/** 确保用户工作区与会话目录存在（0700），并做真实路径归属校验。 */
export function ensureUserDirectories(env: WebEnv, userId: string): UserDirectories {
  if (!isValidUserId(userId)) {
    throw new Error(`无效的用户 id：${userId}`);
  }
  mkdirSync(env.workspaceRoot, { recursive: true, mode: 0o700 });
  mkdirSync(env.sessionRoot, { recursive: true, mode: 0o700 });
  const workspacePath = path.join(env.workspaceRoot, userId);
  const sessionPath = path.join(env.sessionRoot, userId);
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
  mkdirSync(sessionPath, { recursive: true, mode: 0o700 });
  return {
    workspaceDir: ensureInsideRoot(env.workspaceRoot, workspacePath),
    sessionDir: ensureInsideRoot(env.sessionRoot, sessionPath),
  };
}

export interface RuntimeFactoryParams {
  userId: string;
  sessionId: string;
  workspaceDir: string;
  sessionDir: string;
}

export type RuntimeFactory = (params: RuntimeFactoryParams) => Promise<import('learn-agent').HarnessRuntime>;

/** 创建默认运行时工厂：按用户作用域装配核心库；开发/测试可启用 fake Provider。 */
export function createRuntimeFactory(
  env: WebEnv,
  baseConfig: ResolvedConfig,
  logger: Logger,
): RuntimeFactory {
  let registry: ReturnType<typeof createDefaultProviderRegistry> | undefined;
  if (env.devFakeProvider) {
    registry = createDefaultProviderRegistry();
    registry.register('dev-fake', { create: () => createFakeProvider() });
  }
  const warn = (message: string) => {
    logger.warn('harness.runtime.warning', { message: sanitizeField(message, 300) });
  };
  return async ({ userId, sessionId, workspaceDir, sessionDir }) => {
    const scoped = scopeConfig(baseConfig, userId, workspaceDir, sessionDir);
    const config: ResolvedConfig = env.devFakeProvider
      ? { ...scoped, model: { ...scoped.model, type: 'dev-fake', apiKey: '' } }
      : scoped;
    return createHarnessFromConfig(config, {
      ...(registry !== undefined ? { registry } : {}),
      sessionId,
      cwd: workspaceDir,
      env: process.env,
      warn,
    });
  };
}
