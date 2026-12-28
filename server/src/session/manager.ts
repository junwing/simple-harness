import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { SessionMessagesResponse, SessionSummary } from '@harness/web-contract';
import { HarnessError } from 'learn-agent';
import type { Agent, HarnessRuntime, ResolvedConfig } from 'learn-agent';
import { ensureUserDirectories, createRuntimeFactory } from '../config.ts';
import type { RuntimeFactory, UserDirectories } from '../config.ts';
import type { WebEnv } from '../env.ts';
import { ApiError } from '../errors.ts';
import type { Logger } from '../ops/logger.ts';
import type { Metrics } from '../ops/metrics.ts';
import { sanitizeErrorMessage } from '../ops/sanitize.ts';
import {
  getSessionFilePath,
  isValidSessionId,
  listSessions,
  moveSessionToTrash,
  readSessionSummary,
  removeSessionFileIfExists,
  sessionFileExists,
  toWireMessages,
} from './store.ts';

interface ActiveRunState {
  runId: string;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  startedAt: number;
}

interface SessionEntry {
  userId: string;
  sessionId: string;
  runtime: HarnessRuntime;
  busy: boolean;
  activeRun?: ActiveRunState;
  lastActiveAt: number;
}

export interface ActiveRunHandle {
  readonly runId: string;
  readonly controller: AbortController;
  readonly agent: Agent;
  readonly sessionId: string;
  readonly userId: string;
  finish(): void;
}

export interface SessionManagerOptions {
  env: WebEnv;
  baseConfig: ResolvedConfig;
  logger: Logger;
  metrics: Metrics;
  createRuntime?: RuntimeFactory;
  now?: () => number;
  evictionIntervalMs?: number;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: () => {
      if (resolveFn !== undefined) {
        const fn = resolveFn;
        resolveFn = undefined;
        fn();
      }
    },
  };
}

/**
 * 会话运行时池：负责运行时按需加载、会话级互斥、取消、空闲回收、删除与关闭。
 * 所有运行退出路径都必须调用 `handle.finish()` 释放锁。
 */
export class SessionManager {
  private readonly env: WebEnv;
  private readonly baseConfig: ResolvedConfig;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly createRuntime: RuntimeFactory;
  private readonly now: () => number;
  private readonly pool = new Map<string, SessionEntry>();
  private readonly loading = new Map<string, Promise<SessionEntry>>();
  private pendingCreates = 0;
  private evictionTimer: ReturnType<typeof setInterval> | undefined;
  private shutdownPromise: Promise<{ timedOut: boolean }> | undefined;

  constructor(options: SessionManagerOptions) {
    this.env = options.env;
    this.baseConfig = options.baseConfig;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.now = options.now ?? Date.now;
    this.createRuntime =
      options.createRuntime ?? createRuntimeFactory(options.env, options.baseConfig, options.logger);
    const interval = options.evictionIntervalMs ?? 60_000;
    if (interval > 0) {
      this.evictionTimer = setInterval(() => this.evictIdle(), interval);
      this.evictionTimer.unref();
    }
  }

  private resolveDirs(userId: string): UserDirectories {
    try {
      return ensureUserDirectories(this.env, userId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('session.directory_invalid', {
        userId,
        message: sanitizeErrorMessage(message),
      });
      throw new ApiError(403, 'FORBIDDEN', '目录归属校验失败');
    }
  }

  private updateActiveSessionsMetric(): void {
    this.metrics.setActiveSessions(this.pool.size);
  }

  private evictIdleEntry(): boolean {
    let candidate: SessionEntry | undefined;
    for (const entry of this.pool.values()) {
      if (entry.busy || entry.activeRun !== undefined) {
        continue;
      }
      if (candidate === undefined || entry.lastActiveAt < candidate.lastActiveAt) {
        candidate = entry;
      }
    }
    if (candidate === undefined) {
      return false;
    }
    this.pool.delete(candidate.sessionId);
    this.metrics.incSessionEviction();
    this.updateActiveSessionsMetric();
    void candidate.runtime.close().catch((error: unknown) => {
      this.logger.warn('session.close_failed', {
        sessionId: candidate?.sessionId,
        message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      });
    });
    return true;
  }

  /** 预留一个活跃会话槽位；容量已满时优先回收最久未活跃的空闲运行时。 */
  private acquireCapacitySlot(): () => void {
    if (this.pool.size + this.pendingCreates >= this.env.maxActiveSessions) {
      if (!this.evictIdleEntry()) {
        throw new ApiError(503, 'SESSION_CAPACITY', '活跃会话已达到上限');
      }
    }
    this.pendingCreates += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.pendingCreates -= 1;
      }
    };
  }

  private assertSessionId(sessionId: string): void {
    if (!isValidSessionId(sessionId)) {
      throw new ApiError(400, 'INVALID_SESSION_ID', '会话 id 不合法');
    }
  }

  private async assertSessionExists(userId: string, sessionId: string): Promise<UserDirectories> {
    const dirs = this.resolveDirs(userId);
    const filePath = getSessionFilePath(dirs.sessionDir, sessionId);
    if (!sessionFileExists(filePath)) {
      throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    return dirs;
  }

  private async getOrLoadEntry(userId: string, sessionId: string): Promise<SessionEntry> {
    this.assertSessionId(sessionId);
    const existing = this.pool.get(sessionId);
    if (existing !== undefined) {
      if (existing.userId !== userId) {
        throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
      }
      return existing;
    }
    const pending = this.loading.get(sessionId);
    if (pending !== undefined) {
      const entry = await pending;
      if (entry.userId !== userId) {
        throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
      }
      return entry;
    }
    const promise = this.loadEntry(userId, sessionId).finally(() => {
      if (this.loading.get(sessionId) === promise) {
        this.loading.delete(sessionId);
      }
    });
    this.loading.set(sessionId, promise);
    return promise;
  }

  private async loadEntry(userId: string, sessionId: string): Promise<SessionEntry> {
    const dirs = await this.assertSessionExists(userId, sessionId);
    const existing = this.pool.get(sessionId);
    if (existing !== undefined) {
      if (existing.userId !== userId) {
        throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
      }
      return existing;
    }
    const releaseSlot = this.acquireCapacitySlot();
    let runtime: HarnessRuntime | undefined;
    try {
      runtime = await this.createRuntime({
        userId,
        sessionId,
        workspaceDir: dirs.workspaceDir,
        sessionDir: dirs.sessionDir,
      });
      const entry: SessionEntry = {
        userId,
        sessionId,
        runtime,
        busy: false,
        lastActiveAt: this.now(),
      };
      this.pool.set(sessionId, entry);
      this.updateActiveSessionsMetric();
      return entry;
    } catch (error) {
      if (runtime !== undefined) {
        await runtime.close().catch(() => undefined);
      }
      throw this.mapCreateError(error);
    } finally {
      releaseSlot();
    }
  }

  private mapCreateError(error: unknown): ApiError {
    if (error instanceof ApiError) {
      return error;
    }
    if (error instanceof HarnessError && error.code.startsWith('CONFIG_')) {
      return new ApiError(503, 'NOT_READY', '运行时配置不可用');
    }
    this.logger.error('session.runtime_create_failed', {
      message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
    });
    return new ApiError(500, 'INTERNAL_ERROR', '创建会话运行时失败');
  }

  async createSession(userId: string): Promise<SessionSummary> {
    const dirs = this.resolveDirs(userId);
    const releaseSlot = this.acquireCapacitySlot();
    const sessionId = randomUUID();
    const filePath = getSessionFilePath(dirs.sessionDir, sessionId);
    let runtime: HarnessRuntime | undefined;
    try {
      runtime = await this.createRuntime({
        userId,
        sessionId,
        workspaceDir: dirs.workspaceDir,
        sessionDir: dirs.sessionDir,
      });
      const entry: SessionEntry = {
        userId,
        sessionId,
        runtime,
        busy: false,
        lastActiveAt: this.now(),
      };
      this.pool.set(sessionId, entry);
      this.updateActiveSessionsMetric();
      const summary = readSessionSummary(dirs.sessionDir, sessionId);
      if (summary !== undefined) {
        return summary;
      }
      return {
        id: sessionId,
        createdAt: new Date(this.now()).toISOString(),
        updatedAt: new Date(this.now()).toISOString(),
        model: this.baseConfig.model.model,
        ...(this.baseConfig.profile !== undefined ? { profile: this.baseConfig.profile } : {}),
      };
    } catch (error) {
      if (runtime !== undefined) {
        await runtime.close().catch(() => undefined);
        this.pool.delete(sessionId);
        this.updateActiveSessionsMetric();
      }
      removeSessionFileIfExists(filePath);
      throw this.mapCreateError(error);
    } finally {
      releaseSlot();
    }
  }

  async startRun(userId: string, sessionId: string): Promise<ActiveRunHandle> {
    const entry = await this.getOrLoadEntry(userId, sessionId);
    if (entry.busy || entry.activeRun !== undefined) {
      throw new ApiError(409, 'RUN_IN_PROGRESS', '该会话已有运行中的任务');
    }
    const runId = randomUUID();
    const controller = new AbortController();
    const deferred = createDeferred();
    const startedAt = this.now();
    entry.busy = true;
    entry.activeRun = {
      runId,
      controller,
      done: deferred.promise,
      resolveDone: deferred.resolve,
      startedAt,
    };
    entry.lastActiveAt = startedAt;
    this.metrics.incRunStarted();
    const manager = this;
    let finished = false;
    return {
      runId,
      controller,
      agent: entry.runtime.agent,
      sessionId,
      userId,
      finish(): void {
        if (finished) {
          return;
        }
        finished = true;
        const active = entry.activeRun;
        if (active === undefined || active.runId !== runId) {
          return;
        }
        entry.activeRun = undefined;
        entry.busy = false;
        entry.lastActiveAt = manager.now();
        active.resolveDone();
      },
    };
  }

  async cancelRun(userId: string, sessionId: string): Promise<void> {
    this.assertSessionId(sessionId);
    const entry = this.pool.get(sessionId);
    if (entry === undefined) {
      await this.assertSessionExists(userId, sessionId);
      throw new ApiError(409, 'NO_ACTIVE_RUN', '当前没有运行中的任务');
    }
    if (entry.userId !== userId) {
      throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (entry.activeRun === undefined) {
      throw new ApiError(409, 'NO_ACTIVE_RUN', '当前没有运行中的任务');
    }
    entry.activeRun.controller.abort();
  }

  async getMessages(userId: string, sessionId: string): Promise<SessionMessagesResponse> {
    const entry = await this.getOrLoadEntry(userId, sessionId);
    entry.lastActiveAt = this.now();
    const { messages, truncated } = toWireMessages(
      entry.runtime.session.messages,
      this.env.historyMaxMessages,
    );
    return {
      sessionId,
      messages,
      truncated,
      running: entry.busy,
    };
  }

  async listSessions(userId: string): Promise<SessionSummary[]> {
    const dirs = this.resolveDirs(userId);
    return listSessions(dirs.sessionDir, this.env.sessionListMax, (message) => {
      this.logger.warn('session.meta_invalid', { message: sanitizeErrorMessage(message) });
    });
  }

  async deleteSession(userId: string, sessionId: string): Promise<void> {
    this.assertSessionId(sessionId);
    const pending = this.loading.get(sessionId);
    if (pending !== undefined) {
      try {
        await pending;
      } catch {
        // 加载失败会由后续存在性检查返回 404
      }
    }
    const dirs = await this.assertSessionExists(userId, sessionId);
    const entry = this.pool.get(sessionId);
    if (entry !== undefined && entry.userId !== userId) {
      throw new ApiError(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    if (entry !== undefined && (entry.busy || entry.activeRun !== undefined)) {
      throw new ApiError(409, 'RUN_IN_PROGRESS', '该会话正在运行，无法删除');
    }
    if (entry !== undefined) {
      await entry.runtime.close().catch((error: unknown) => {
        this.logger.warn('session.close_failed', {
          sessionId,
          message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
        });
      });
    }
    try {
      moveSessionToTrash(dirs.sessionDir, sessionId, this.now());
    } catch {
      this.pool.delete(sessionId);
      this.updateActiveSessionsMetric();
      throw new ApiError(500, 'INTERNAL_ERROR', '删除会话失败');
    }
    this.pool.delete(sessionId);
    this.updateActiveSessionsMetric();
  }

  /** 回收超过空闲 TTL 且未运行的运行时；可被定时器与测试直接调用。 */
  evictIdle(): number {
    const current = this.now();
    let evicted = 0;
    for (const [sessionId, entry] of [...this.pool.entries()]) {
      if (entry.busy || entry.activeRun !== undefined) {
        continue;
      }
      if (current - entry.lastActiveAt <= this.env.sessionIdleTtlMs) {
        continue;
      }
      this.pool.delete(sessionId);
      this.metrics.incSessionEviction();
      evicted += 1;
      void entry.runtime.close().catch((error: unknown) => {
        this.logger.warn('session.close_failed', {
          sessionId,
          message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
        });
      });
    }
    if (evicted > 0) {
      this.updateActiveSessionsMetric();
    }
    return evicted;
  }

  getActiveSessionCount(): number {
    return this.pool.size;
  }

  /** 优雅关闭：中止在途运行并等待收尾（或超时），随后关闭全部运行时。 */
  shutdown(drainMs: number): Promise<{ timedOut: boolean }> {
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.performShutdown(drainMs);
    return this.shutdownPromise;
  }

  private async performShutdown(drainMs: number): Promise<{ timedOut: boolean }> {
    if (this.evictionTimer !== undefined) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = undefined;
    }
    const activeStates: ActiveRunState[] = [];
    for (const entry of this.pool.values()) {
      if (entry.activeRun !== undefined) {
        activeStates.push(entry.activeRun);
        entry.activeRun.controller.abort();
      }
    }
    let timedOut = false;
    if (activeStates.length > 0) {
      const allDone = Promise.all(activeStates.map((state) => state.done)).then(() => false);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), drainMs);
        timer.unref();
      });
      timedOut = await Promise.race([allDone, timeout]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (timedOut) {
        this.logger.warn('shutdown.drain_timeout', { activeRuns: activeStates.length });
      }
    }
    const entries = [...this.pool.values()];
    this.pool.clear();
    this.updateActiveSessionsMetric();
    await Promise.all(
      entries.map((entry) =>
        entry.runtime.close().catch((error: unknown) => {
          this.logger.warn('session.close_failed', {
            sessionId: entry.sessionId,
            message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
          });
        }),
      ),
    );
    return { timedOut };
  }
}
