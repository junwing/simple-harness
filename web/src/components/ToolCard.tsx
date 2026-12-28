import { useState } from 'react';
import type { ToolCardState } from '../types.ts';
import { formatJson } from '../utils/display.ts';

const COLLAPSE_THRESHOLD = 2000;

function LongText({ text, label }: { text: string; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = text.length > COLLAPSE_THRESHOLD;
  const visible = collapsible && !expanded ? `${text.slice(0, COLLAPSE_THRESHOLD)}\n…` : text;
  return (
    <div className="tool-section">
      <div className="tool-label">{label}</div>
      <pre className="tool-pre">{visible}</pre>
      {collapsible && (
        <button
          className="link-button"
          type="button"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      )}
    </div>
  );
}

export function ToolCard({ tool }: { tool: ToolCardState }) {
  const statusLabel =
    tool.status === 'running' ? '运行中' : tool.status === 'error' ? '失败' : '完成';
  return (
    <section className={`tool-card tool-${tool.status}`}>
      <header className="tool-header">
        <span className="tool-name">{tool.call.name}</span>
        <span className="tool-status">{statusLabel}</span>
      </header>
      <LongText text={formatJson(tool.call.input)} label="输入" />
      {tool.result !== undefined && (
        <LongText
          text={tool.result.content}
          label={tool.result.isError ? '结果（失败）' : '结果'}
        />
      )}
    </section>
  );
}
