import type { DisplayMessage, RunState } from '../types.ts';
import { MessageItem } from './MessageItem.tsx';
import { UsageBar } from './UsageBar.tsx';

export interface MessageListProps {
  messages: DisplayMessage[];
  run?: RunState;
  loading: boolean;
  error?: string;
}

export function MessageList({ messages, run, loading, error }: MessageListProps) {
  return (
    <div className="message-list">
      {loading && <div className="loading-hint">加载历史消息…</div>}
      {error !== undefined && (
        <div className="run-error" role="alert">
          {error}
        </div>
      )}
      {!loading && messages.length === 0 && (
        <div className="empty-chat">还没有消息，发送一条消息开始对话。</div>
      )}
      {messages.map((message) => (
        <MessageItem key={message.id} message={message} />
      ))}
      {run?.running === true && <div className="run-status">正在生成…</div>}
      {run?.cancelled === true && <div className="run-status">已取消</div>}
      {run?.runEndReason === 'max_steps' && (
        <div className="run-notice">已达到最大步数</div>
      )}
      {run?.usage !== undefined && <UsageBar usage={run.usage} />}
      {run?.error !== undefined && (
        <div className="run-error" role="alert">
          {run.error.message}
        </div>
      )}
    </div>
  );
}
