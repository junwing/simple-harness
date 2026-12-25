/** Node.js setTimeout 接受的最大延迟（32 位有符号整数上限），超过会被静默钳成 1 ms。 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * 把延迟收敛到 setTimeout 可安全表示的范围。
 * 非正数或非有限值按 0 处理，避免 Node 打印 TimeoutOverflowWarning 后立刻触发。
 */
export function clampTimerDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  return Math.min(ms, MAX_TIMER_DELAY_MS);
}
