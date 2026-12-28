import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { UserStore } from './auth/users.ts';
import { createApp } from './app.ts';
import type { AppLifecycle } from './app.ts';
import { createRuntimeFactory, ensureUserDirectories, loadBaseConfig } from './config.ts';
import { parseEnv, validateStartupEnvironment } from './env.ts';
import { Logger } from './ops/logger.ts';
import { Metrics } from './ops/metrics.ts';
import { sanitizeField } from './ops/sanitize.ts';
import { SessionManager } from './session/manager.ts';

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  validateStartupEnvironment(env);
  const logger = new Logger({ level: env.logLevel });
  const baseConfig = loadBaseConfig(env, process.env);
  for (const warning of baseConfig.warnings) {
    logger.warn('config.warning', {
      code: warning.code,
      message: sanitizeField(warning.message, 300),
    });
  }
  const users = UserStore.load(env.authFile);
  for (const user of users.list()) {
    try {
      ensureUserDirectories(env, user.id);
    } catch (error) {
      throw new Error(
        `用户 ${user.id} 的目录校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const metrics = new Metrics();
  const lifecycle: AppLifecycle = { shuttingDown: false };
  const manager = new SessionManager({
    env,
    baseConfig,
    logger,
    metrics,
    createRuntime: createRuntimeFactory(env, baseConfig, logger),
  });
  const app = createApp({
    env,
    baseConfig,
    users,
    logger,
    metrics,
    manager,
    lifecycle,
  });

  const server = serve({ fetch: app.fetch, hostname: env.host, port: env.port });
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    lifecycle.shuttingDown = true;
    logger.info('server.shutdown.start', { signal });
    const closePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      const result = await manager.shutdown(env.shutdownDrainMs);
      logger.info('server.shutdown.complete', { timedOut: result.timedOut });
      const closeable = server as unknown as { closeAllConnections?: () => void };
      closeable.closeAllConnections?.();
      await Promise.race([
        closePromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          timer.unref();
        }),
      ]);
      process.exit(0);
    } catch (error) {
      logger.error('server.shutdown_failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('uncaughtException', (error) => {
    logger.error('process.uncaught_exception', {
      message: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('process.unhandled_rejection', {
      message: reason instanceof Error ? reason.message : String(reason),
    });
  });

  logger.info('server.startup', {
    version: readPackageVersion(),
    nodeEnv: env.nodeEnv,
    address: `${env.host}:${env.port}`,
    model: baseConfig.model.model,
    profile: baseConfig.profile ?? 'default',
    sessionStorage: 'file',
    tools: `builtin=${baseConfig.tools.builtin.enabled},shell=false`,
    fakeProvider: env.devFakeProvider,
  });
}

main().catch((error: unknown) => {
  process.stderr.write(
    `启动失败：${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
