import type { SessionSummary } from '@harness/web-contract';
import type { RunState } from '../types.ts';

export interface SessionListProps {
  sessions: SessionSummary[];
  activeId: string | null;
  runs: Record<string, RunState>;
  creating: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onDelete: (id: string) => void;
}

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString();
}

export function SessionList({
  sessions,
  activeId,
  runs,
  creating,
  onSelect,
  onCreate,
  onDelete,
}: SessionListProps) {
  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="sidebar-title">会话</span>
        <button
          className="secondary-button"
          type="button"
          onClick={onCreate}
          disabled={creating}
        >
          {creating ? '创建中…' : '新建会话'}
        </button>
      </div>
      {sessions.length === 0 ? (
        <p className="empty-hint">暂无会话，点击“新建会话”开始。</p>
      ) : (
        <ul className="session-list">
          {sessions.map((session) => {
            const running = runs[session.id]?.running === true;
            return (
              <li
                key={session.id}
                className={`session-item${session.id === activeId ? ' active' : ''}`}
              >
                <button
                  className="session-select"
                  type="button"
                  onClick={() => onSelect(session.id)}
                >
                  <span className="session-id">{session.id.slice(0, 8)}</span>
                  <span className="session-meta">
                    {session.model}
                    {running ? ' · 运行中' : ''}
                  </span>
                  <span className="session-time">{formatUpdatedAt(session.updatedAt)}</span>
                </button>
                <button
                  className="icon-button danger"
                  type="button"
                  aria-label="删除会话"
                  title={running ? '运行中无法删除' : '删除会话'}
                  disabled={running}
                  onClick={() => onDelete(session.id)}
                >
                  删除
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
