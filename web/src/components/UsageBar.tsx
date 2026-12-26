import type { UsageWire } from '@harness/web-contract';

export function UsageBar({ usage }: { usage: UsageWire }) {
  return (
    <div className="usage-bar">
      <span>输入 token：{usage.inputTokens}</span>
      <span>输出 token：{usage.outputTokens}</span>
      {usage.cacheReadInputTokens !== undefined && (
        <span>缓存读取：{usage.cacheReadInputTokens}</span>
      )}
      {usage.cacheCreationInputTokens !== undefined && (
        <span>缓存写入：{usage.cacheCreationInputTokens}</span>
      )}
    </div>
  );
}
