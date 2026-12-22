import { randomUUID } from 'node:crypto';
import type { Message } from './types.ts';

/** 会话：保存一轮或多轮交互的完整消息历史。 */
export interface Session {
  readonly id: string;
  readonly messages: readonly Message[];
  append(message: Message): void;
  clear(): void;
}

/** 内存会话实现；不做上下文压缩或裁剪。 */
export class InMemorySession implements Session {
  readonly id: string;
  private readonly history: Message[] = [];

  constructor(id: string = randomUUID()) {
    this.id = id;
  }

  get messages(): readonly Message[] {
    return this.history;
  }

  append(message: Message): void {
    this.history.push(message);
  }

  clear(): void {
    this.history.length = 0;
  }
}
