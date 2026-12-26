export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

/** 滑动窗口计数器（内存态，单实例）。 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: { windowMs: number; now?: () => number }) {
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
    if (options.now === undefined) {
      const timer = setInterval(() => this.cleanup(), 60_000);
      timer.unref();
    }
  }

  /** 记录一次请求并判断是否超过上限；超限时不写入时间戳。 */
  consume(key: string, limit: number): RateLimitDecision {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length >= limit) {
      this.hits.set(key, list);
      const oldest = list[0] ?? current;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    list.push(current);
    this.hits.set(key, list);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  cleanup(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, list] of this.hits) {
      const remaining = list.filter((ts) => ts > cutoff);
      if (remaining.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, remaining);
      }
    }
  }
}

/** 登录失败次数统计：按 IP + 用户名在窗口内累计。 */
export class LoginAttemptTracker {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: { windowMs: number; maxAttempts: number; now?: () => number }) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
    this.now = options.now ?? Date.now;
    if (options.now === undefined) {
      const timer = setInterval(() => this.cleanup(), 60_000);
      timer.unref();
    }
  }

  check(key: string): { blocked: boolean; retryAfterSeconds: number } {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length === 0) {
      this.failures.delete(key);
      return { blocked: false, retryAfterSeconds: 0 };
    }
    this.failures.set(key, list);
    if (list.length >= this.maxAttempts) {
      const oldest = list[0] ?? current;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - current) / 1000));
      return { blocked: true, retryAfterSeconds };
    }
    return { blocked: false, retryAfterSeconds: 0 };
  }

  recordFailure(key: string): void {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((ts) => ts > cutoff);
    list.push(current);
    this.failures.set(key, list);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  cleanup(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, list] of this.failures) {
      const remaining = list.filter((ts) => ts > cutoff);
      if (remaining.length === 0) {
        this.failures.delete(key);
      } else {
        this.failures.set(key, remaining);
      }
    }
  }
}
