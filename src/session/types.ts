import type { Message } from '../types.ts';

/** 单步模型思考记录；仅用于审计与展示，不参与模型消息历史。 */
export interface ThinkingRecord {
  runId: string;
  step: number;
  /** step 从 1 开始，与该 step 的 Assistant 消息对齐。 */
  /** 思考起止：首个 reasoning_delta 到最后一个 reasoning_delta 的时间差（不含后续正文生成时间）。 */
  durationMs: number;
  text: string;
  /** 超过 agent.thinking.maxBytes 被截断时为 true。 */
  truncated?: boolean;
}

/** 会话：保存一轮或多轮交互的完整消息历史。 */
export interface Session {
  readonly id: string;
  readonly messages: readonly Message[];
  /** 当前会话的思考记录（按产出顺序）；回放时从文件恢复。 */
  readonly thinking: readonly ThinkingRecord[];
  append(message: Message): void;
  appendThinking(record: ThinkingRecord): void;
  clear(): void;
}

/** 新建文件会话时写入元数据所需的运行时上下文。 */
export interface SessionMetaContext {
  model: string;
  profile?: string;
  cwd: string;
}

/** 会话文件首行的元数据记录（不含记录类别字段 `type`）。 */
export interface SessionMeta extends SessionMetaContext {
  version: 1;
  id: string;
  createdAt: string;
}

export interface SessionOpenOptions {
  /** 指定已有会话 id 以回放历史；不传则创建新会话（UUID）。 */
  id?: string;
}

/** 会话工厂：按存储方式创建或续接会话。 */
export interface SessionFactory {
  open(options?: SessionOpenOptions): Session;
}

export interface SessionFactoryOptions {
  storage: 'memory' | 'file';
  /** file 存储时的会话目录（绝对路径）。 */
  dir?: string;
  /** 新会话的元数据上下文。 */
  meta: SessionMetaContext;
  /** 会话回放告警输出；默认输出到 console.warn。 */
  warn?: (message: string) => void;
}
