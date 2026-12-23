import { randomUUID } from 'node:crypto';
import type { Message } from '../types.ts';
import type { Session } from './types.ts';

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
