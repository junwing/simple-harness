import { memo } from 'react';
import { renderMarkdown } from '../markdown.ts';
import type { DisplayMessage } from '../types.ts';
import { ToolCard } from './ToolCard.tsx';

export const MessageItem = memo(function MessageItem({ message }: { message: DisplayMessage }) {
  if (message.role === 'user') {
    return (
      <div className="message message-user">
        <div className="message-role">你</div>
        <div className="user-text">{message.text}</div>
      </div>
    );
  }
  return (
    <div className="message message-assistant">
      <div className="message-role">助手</div>
      {message.text !== '' && (
        <div
          className="markdown"
          // 渲染结果已经过 markdown-it(html:false) + DOMPurify 白名单清洗
          dangerouslySetInnerHTML={{ __html: renderMarkdown(message.text) }}
        />
      )}
      {message.tools.map((tool) => (
        <ToolCard key={tool.call.id} tool={tool} />
      ))}
      {message.pending === true && <span className="pending-indicator">…</span>}
    </div>
  );
});
