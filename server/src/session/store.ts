import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  chmodSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import type { MessageWire, SessionSummary } from '@harness/web-contract';
import type { Message } from 'learn-agent';

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_META_LINE_BYTES = 64 * 1024;
export const MAX_WIRE_CONTENT_BYTES = 32 * 1024;
export const TRUNCATED_MARKER = '…[truncated]';

export interface SessionMetaRecord {
  version: 1;
  id: string;
  createdAt: string;
  model: string;
  profile?: string;
  cwd: string;
}

export function isValidSessionId(id: string): boolean {
  return id !== '.' && id !== '..' && SESSION_ID_PATTERN.test(id);
}

export function getSessionFilePath(sessionDir: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error('无效的会话 id');
  }
  return path.join(sessionDir, `${sessionId}.jsonl`);
}

/** 仅认可普通文件；符号链接一律视为不存在，避免越界读取。 */
export function sessionFileExists(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function readFirstLine(filePath: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return undefined;
  }
  try {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(4096);
    let total = 0;
    while (total < MAX_META_LINE_BYTES) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, total);
      if (bytesRead <= 0) {
        break;
      }
      const slice = buffer.subarray(0, bytesRead);
      const newline = slice.indexOf(0x0a);
      if (newline >= 0) {
        chunks.push(Buffer.from(slice.subarray(0, newline)));
        return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
      }
      chunks.push(Buffer.from(slice));
      total += bytesRead;
    }
    if (chunks.length === 0) {
      return undefined;
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export function parseSessionMetaLine(line: string, expectedId: string): SessionMetaRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (record.type !== 'meta' || record.version !== 1) {
    return undefined;
  }
  if (
    record.id !== expectedId ||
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

export function readSessionMeta(filePath: string, sessionId: string): SessionMetaRecord | undefined {
  const line = readFirstLine(filePath);
  if (line === undefined) {
    return undefined;
  }
  return parseSessionMetaLine(line, sessionId);
}

export function readSessionSummary(sessionDir: string, sessionId: string): SessionSummary | undefined {
  if (!isValidSessionId(sessionId)) {
    return undefined;
  }
  const filePath = getSessionFilePath(sessionDir, sessionId);
  if (!sessionFileExists(filePath)) {
    return undefined;
  }
  const meta = readSessionMeta(filePath, sessionId);
  if (meta === undefined) {
    return undefined;
  }
  let updatedAt: string;
  try {
    updatedAt = statSync(filePath).mtime.toISOString();
  } catch {
    return undefined;
  }
  return {
    id: sessionId,
    createdAt: meta.createdAt,
    updatedAt,
    model: meta.model,
    ...(meta.profile !== undefined ? { profile: meta.profile } : {}),
  };
}

/**
 * 扫描用户会话目录下的 `*.jsonl`，按 mtime 降序返回最多 max 条。
 * 忽略 `.trash`、非法文件名与损坏文件，并通过 warn 告警。
 */
export function listSessions(
  sessionDir: string,
  max: number,
  warn?: (message: string) => void,
): SessionSummary[] {
  let entries;
  try {
    entries = readdirSync(sessionDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const summaries: SessionSummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl') || entry.name.startsWith('.')) {
      continue;
    }
    const sessionId = entry.name.slice(0, -'.jsonl'.length);
    if (!isValidSessionId(sessionId)) {
      continue;
    }
    const filePath = path.join(sessionDir, entry.name);
    try {
      const meta = readSessionMeta(filePath, sessionId);
      if (meta === undefined) {
        warn?.(`会话文件元数据无效已跳过：${entry.name}`);
        continue;
      }
      const updatedAt = statSync(filePath).mtime.toISOString();
      summaries.push({
        id: sessionId,
        createdAt: meta.createdAt,
        updatedAt,
        model: meta.model,
        ...(meta.profile !== undefined ? { profile: meta.profile } : {}),
      });
    } catch {
      warn?.(`会话文件读取失败已跳过：${entry.name}`);
    }
  }
  summaries.sort((a, b) => {
    const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });
  return summaries.slice(0, max);
}

/** 将会话文件移入 `<sessionDir>/.trash/`（目录权限 0700）；返回目标路径。 */
export function moveSessionToTrash(
  sessionDir: string,
  sessionId: string,
  nowMs: number = Date.now(),
): string {
  const source = getSessionFilePath(sessionDir, sessionId);
  if (!sessionFileExists(source)) {
    throw new Error('会话文件不存在');
  }
  const trashDir = path.join(sessionDir, '.trash');
  mkdirSync(trashDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(trashDir, 0o700);
  } catch {
    // 忽略无法修改权限的场景，目录由服务账号创建时已为 0700
  }
  let target = path.join(trashDir, `${sessionId}-${nowMs}.jsonl`);
  let suffix = 1;
  while (existsSync(target)) {
    target = path.join(trashDir, `${sessionId}-${nowMs}-${suffix}.jsonl`);
    suffix += 1;
  }
  renameSync(source, target);
  return target;
}

export function removeSessionFileIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // 文件可能尚未创建
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
    return value;
  }
  const marker = TRUNCATED_MARKER;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  // 避免在代理对中间截断产生孤立代理项
  const charCode = value.charCodeAt(end - 1);
  if (end > 0 && charCode >= 0xd800 && charCode <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}${marker}`;
}

/** 历史消息输出前做长度保护，避免超大工具输出拖垮浏览器。 */
export function toWireMessages(
  messages: readonly Message[],
  maxMessages: number,
): { messages: MessageWire[]; truncated: boolean } {
  const truncated = messages.length > maxMessages;
  const selected = truncated ? messages.slice(messages.length - maxMessages) : messages;
  const wire: MessageWire[] = selected.map((message) => ({
    role: message.role,
    content: message.content.map((block) => {
      switch (block.type) {
        case 'text':
          return { type: 'text', text: truncateUtf8(block.text, MAX_WIRE_CONTENT_BYTES) };
        case 'tool_use':
          return {
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          };
        case 'tool_result':
          return {
            type: 'tool_result',
            toolUseId: block.toolUseId,
            content: truncateUtf8(block.content, MAX_WIRE_CONTENT_BYTES),
            ...(block.isError !== undefined ? { isError: block.isError } : {}),
          };
      }
    }),
  }));
  return { messages: wire, truncated };
}
