import type { Message } from '../types.ts';

/** 会话：保存一轮或多轮交互的完整消息历史。 */
export interface Session {
  readonly id: string;
  readonly messages: readonly Message[];
  append(message: Message): void;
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
