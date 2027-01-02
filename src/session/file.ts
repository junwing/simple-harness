import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HarnessError } from '../errors.ts';
import type { Message } from '../types.ts';
import type { Session, SessionMeta, SessionMetaContext, ThinkingRecord } from './types.ts';

export interface FileSessionOptions {
  /** 会话目录（绝对路径），不存在时自动创建。 */
  dir: string;
  /** 新会话元数据上下文。 */
  meta: SessionMetaContext;
  /** 不传则新建 UUID 会话；传入则回放已有会话，文件不存在时按该 id 新建。 */
  id?: string;
  /** 回放告警输出，默认输出到 console.warn。 */
  warn?: (message: string) => void;
}

interface ReplayResult {
  meta?: SessionMeta;
  messages: Message[];
  thinking: ThinkingRecord[];
}

/**
 * 文件会话：每个会话对应 `<dir>/<id>.jsonl`。
 * 首行为 meta 记录，其后追加 message / clear 记录；clear 不清空文件，便于审计与回放。
 */
export class FileSession implements Session {
  readonly id: string;
  readonly filePath: string;
  readonly meta: SessionMeta;

  private readonly history: Message[] = [];
  private readonly thinkingHistory: ThinkingRecord[] = [];
  private readonly warn: (message: string) => void;
  private needsNewline = false;

  constructor(options: FileSessionOptions) {
    const id = options.id ?? randomUUID();
    if (!isValidSessionId(id)) {
      throw new HarnessError(`无效的会话 id：${id}`, { code: 'SESSION_INVALID_ID' });
    }
    this.id = id;
    this.warn = options.warn ?? ((message) => { console.warn(`[session] ${message}`); });
    this.filePath = path.join(options.dir, `${id}.jsonl`);

    const fallbackMeta = buildMeta(id, options.meta, new Date().toISOString());
    let loadedMeta: SessionMeta | undefined;
    let needsInit = true;

    if (existsSync(this.filePath)) {
      const text = readSessionFile(this.filePath);
      if (text !== '') {
        needsInit = false;
        this.needsNewline = !text.endsWith('\n');
        const replay = replaySessionText(text, this.filePath, this.warn);
        this.history.push(...replay.messages);
        this.thinkingHistory.push(...replay.thinking);
        loadedMeta = replay.meta;
        if (loadedMeta === undefined) {
          this.warn(`会话文件缺少有效元数据记录：${this.filePath}`);
        } else if (loadedMeta.id !== id) {
          this.warn(`会话元数据 id "${loadedMeta.id}" 与文件名不一致：${this.filePath}`);
        }
      }
    }

    this.meta = loadedMeta !== undefined && loadedMeta.id === id ? loadedMeta : fallbackMeta;
    if (needsInit) {
      writeNewSessionFile(options.dir, this.filePath, this.meta);
    }
  }

  get messages(): readonly Message[] {
    return this.history;
  }

  get thinking(): readonly ThinkingRecord[] {
    return this.thinkingHistory;
  }

  append(message: Message): void {
    this.appendRecord({ type: 'message', message });
    this.history.push(message);
  }

  appendThinking(record: ThinkingRecord): void {
    this.appendRecord({ type: 'thinking', thinking: record });
    this.thinkingHistory.push(record);
  }

  clear(): void {
    this.appendRecord({ type: 'clear' });
    this.history.length = 0;
    this.thinkingHistory.length = 0;
  }

  private appendRecord(
    record:
      | { type: 'message'; message: Message }
      | { type: 'thinking'; thinking: ThinkingRecord }
      | { type: 'clear' },
  ): void {
    const prefix = this.needsNewline ? '\n' : '';
    try {
      appendFileSync(this.filePath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
    } catch (cause) {
      throw new HarnessError(`写入会话文件失败：${this.filePath}`, {
        code: 'SESSION_IO_ERROR',
        cause,
      });
    }
    this.needsNewline = false;
  }
}

function buildMeta(id: string, context: SessionMetaContext, createdAt: string): SessionMeta {
  return {
    version: 1,
    id,
    createdAt,
    model: context.model,
    ...(context.profile !== undefined ? { profile: context.profile } : {}),
    cwd: context.cwd,
  };
}

function isValidSessionId(id: string): boolean {
  return id !== '.' && id !== '..' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
}

function readSessionFile(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw new HarnessError(`读取会话文件失败：${filePath}`, { code: 'SESSION_IO_ERROR', cause });
  }
}

function writeNewSessionFile(dir: string, filePath: string, meta: SessionMeta): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, `${JSON.stringify({ type: 'meta', ...meta })}\n`, 'utf8');
  } catch (cause) {
    throw new HarnessError(`创建会话文件失败：${filePath}`, { code: 'SESSION_IO_ERROR', cause });
  }
}

function replaySessionText(
  text: string,
  filePath: string,
  warn: (message: string) => void,
): ReplayResult {
  const result: ReplayResult = { messages: [], thinking: [] };
  for (const [index, line] of splitCompleteLines(text, filePath, warn).entries()) {
    const record = parseRecord(line, filePath, index + 1, warn);
    if (record === undefined) {
      continue;
    }
    applyRecord(record, result, filePath, index + 1, warn);
  }
  return result;
}

/**
 * 末尾没有换行符的行：若已是完整 JSON 则正常回放（后续追加时会补换行，回放结果保持一致）；
 * 仅将无法解析的半截 JSON 视为未写完而忽略并告警。
 */
function splitCompleteLines(
  text: string,
  filePath: string,
  warn: (message: string) => void,
): string[] {
  const lines = text.split('\n');
  const last = lines.pop();
  if (last !== undefined && last !== '' && !isCompleteJson(last)) {
    warn(`忽略末尾不完整会话记录：${filePath}`);
  } else if (last !== undefined && last !== '') {
    lines.push(last);
  }
  return lines;
}

function isCompleteJson(line: string): boolean {
  try {
    JSON.parse(line.endsWith('\r') ? line.slice(0, -1) : line);
    return true;
  } catch {
    return false;
  }
}

function parseRecord(
  line: string,
  filePath: string,
  lineNumber: number,
  warn: (message: string) => void,
): Record<string, unknown> | undefined {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (normalized.trim() === '') {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    warn(`会话记录不是合法 JSON（第 ${lineNumber} 行），已跳过：${filePath}`);
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    warn(`会话记录格式无效（第 ${lineNumber} 行），已跳过：${filePath}`);
    return undefined;
  }
  return parsed;
}

function applyRecord(
  record: Record<string, unknown>,
  result: ReplayResult,
  filePath: string,
  lineNumber: number,
  warn: (message: string) => void,
): void {
  switch (record.type) {
    case 'meta': {
      const meta = parseMeta(record);
      if (meta === undefined) {
        warn(`会话元数据格式无效（第 ${lineNumber} 行），已忽略：${filePath}`);
        return;
      }
      if (result.meta === undefined) {
        result.meta = meta;
      } else {
        warn(`重复的会话元数据记录（第 ${lineNumber} 行），已忽略：${filePath}`);
      }
      return;
    }
    case 'message': {
      if (!isSessionMessage(record.message)) {
        warn(`会话消息记录格式无效（第 ${lineNumber} 行），已跳过：${filePath}`);
        return;
      }
      result.messages.push(record.message);
      return;
    }
    case 'thinking': {
      const thinking = parseThinkingRecord(record.thinking);
      if (thinking === undefined) {
        warn(`会话思考记录格式无效（第 ${lineNumber} 行），已跳过：${filePath}`);
        return;
      }
      result.thinking.push(thinking);
      return;
    }
    case 'clear': {
      result.messages.length = 0;
      result.thinking.length = 0;
      return;
    }
    default: {
      warn(`未知会话记录类型 "${String(record.type)}"（第 ${lineNumber} 行），已跳过：${filePath}`);
    }
  }
}

function parseMeta(record: Record<string, unknown>): SessionMeta | undefined {
  if (
    record.version !== 1 ||
    typeof record.id !== 'string' ||
    typeof record.createdAt !== 'string' ||
    typeof record.model !== 'string' ||
    typeof record.cwd !== 'string'
  ) {
    return undefined;
  }
  if (record.profile !== undefined && typeof record.profile !== 'string') {
    return undefined;
  }
  return {
    version: 1,
    id: record.id,
    createdAt: record.createdAt,
    model: record.model,
    ...(record.profile !== undefined ? { profile: record.profile } : {}),
    cwd: record.cwd,
  };
}

function parseThinkingRecord(value: unknown): ThinkingRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    typeof value.runId !== 'string' ||
    value.runId === '' ||
    typeof value.step !== 'number' ||
    !Number.isInteger(value.step) ||
    value.step < 1 ||
    typeof value.durationMs !== 'number' ||
    !Number.isFinite(value.durationMs) ||
    value.durationMs < 0 ||
    typeof value.text !== 'string'
  ) {
    return undefined;
  }
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') {
    return undefined;
  }
  return {
    runId: value.runId,
    step: value.step,
    durationMs: value.durationMs,
    text: value.text,
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}

function isSessionMessage(value: unknown): value is Message {
  if (!isRecord(value)) {
    return false;
  }
  if (value.role !== 'user' && value.role !== 'assistant') {
    return false;
  }
  if (!Array.isArray(value.content)) {
    return false;
  }
  return value.content.every((block) => isRecord(block) && typeof block.type === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
