import { randomUUID } from 'node:crypto';
import type { Message } from '../types.ts';
import type { Session, ThinkingRecord } from './types.ts';

/** 内存会话实现；不做上下文压缩或裁剪。 */
export class InMemorySession implements Session {
  readonly id: string;
  private readonly history: Message[] = [];
  private readonly thinkingHistory: ThinkingRecord[] = [];

  constructor(id: string = randomUUID()) {
    this.id = id;
  }

  get messages(): readonly Message[] {
    return this.history;
  }

  get thinking(): readonly ThinkingRecord[] {
    return this.thinkingHistory;
  }

  append(message: Message): void {
    this.history.push(message);
  }

  appendThinking(record: ThinkingRecord): void {
    this.thinkingHistory.push(record);
  }

  clear(): void {
    this.history.length = 0;
    this.thinkingHistory.length = 0;
  }
}
