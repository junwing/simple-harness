/** 记忆条目类型。 */
export const MEMORY_KINDS = ['preference', 'fact', 'decision', 'lesson'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** 记忆作用域：用户级 / 项目级。 */
export type MemoryScope = 'user' | 'project';

export interface MemorySource {
  sessionId: string;
}

/** 回放合并后的活动条目；`scope` 由所属 store 决定，不写入事件行。 */
export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  source: MemorySource;
}

export interface MemoryUpsertEvent {
  type: 'upsert';
  id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  source: MemorySource;
}

export interface MemoryDeleteEvent {
  type: 'delete';
  id: string;
  updatedAt: string;
  source: MemorySource;
}

/** 事件日志行；只有 upsert 与 delete 两种。 */
export type MemoryEvent = MemoryUpsertEvent | MemoryDeleteEvent;

export interface MemoryRememberInput {
  /** 传入则整体覆盖已有条目；不传则新建。 */
  id?: string;
  /** 新建时的目标 scope（由工具层解析，store 自身固定 scope）。 */
  scope?: MemoryScope;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
}

export interface MemoryRecallInput {
  query?: string;
  kind?: MemoryKind;
  tags?: string[];
  scope?: MemoryScope;
  limit?: number;
}

export interface MemoryWriteContext {
  sessionId: string;
  signal?: AbortSignal;
}

/** 标题长度上限（按 Unicode 码点计）。 */
export const MAX_MEMORY_TITLE_CHARS = 120;
/** 标签数量上限。 */
export const MAX_MEMORY_TAGS = 8;
/** 单个标签长度上限（按 Unicode 码点计）。 */
export const MAX_MEMORY_TAG_CHARS = 32;
/** id 长度上限（`m_` + 最多 64 字符），schema 与回放 / 工具校验共用。 */
export const MAX_MEMORY_ID_CHARS = 66;
/** 写入软配额（4 MiB）：超过拒绝新建 / 更新，50% / 80% 各告警一次。 */
export const MAX_MEMORY_STORE_BYTES = 4 * 1024 * 1024;
/** 读取与 append 硬上限（32 MiB）：加载超限禁用 scope，任何 append 超限拒绝。 */
export const MAX_MEMORY_STORE_READ_BYTES = 32 * 1024 * 1024;

export const MEMORY_ID_PATTERN = /^m_[A-Za-z0-9-]{1,64}$/;
export const MEMORY_ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * 被禁控制字符集：C0、DEL、C1 以及零宽 / 双向格式控制符。
 * 写入校验、回放告警、输出转义与 10.4.1 压缩脚本共用同一口径。
 */
export const MEMORY_FORBIDDEN_CHARS =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/;

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value);
}

/** 校验 ISO 8601 时间戳：匹配固定格式且 `new Date` 可解析（兼容 toISOString 输出）。 */
export function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    MEMORY_ISO_TIMESTAMP_PATTERN.test(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

export function isValidMemoryId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_MEMORY_ID_CHARS &&
    MEMORY_ID_PATTERN.test(value)
  );
}

export function isMemorySource(value: unknown): value is MemorySource {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { sessionId?: unknown }).sessionId === 'string'
  );
}

/** 按 Unicode 码点计数，与 schema maxLength 的计数口径一致。 */
export function codePointLength(text: string): number {
  return [...text].length;
}

export interface ForbiddenCharHit {
  character: string;
  codePoint: number;
  index: number;
}

function isForbiddenCodeUnit(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x206f) ||
    code === 0xfeff
  );
}

/** 查找首个被禁控制字符；`allowNewlines` 用于 content 允许 `\n` 与 `\t`。 */
export function findForbiddenChar(
  text: string,
  options: { allowNewlines?: boolean } = {},
): ForbiddenCharHit | undefined {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (options.allowNewlines === true && (code === 0x0a || code === 0x09)) {
      continue;
    }
    if (isForbiddenCodeUnit(code)) {
      return {
        character: text[index] as string,
        codePoint: code,
        index,
      };
    }
  }
  return undefined;
}

export function hasForbiddenChars(
  text: string,
  options: { allowNewlines?: boolean } = {},
): boolean {
  return findForbiddenChar(text, options) !== undefined;
}

/** 将违规字符替换为 `\uXXXX` 可见转义，避免终端 / 日志转义注入与双向伪装。 */
export function sanitizeForOutput(
  text: string,
  options: { allowNewlines?: boolean } = {},
): string {
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (options.allowNewlines === true && (code === 0x0a || code === 0x09)) {
      result += text[index];
      continue;
    }
    if (isForbiddenCodeUnit(code)) {
      result += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    result += text[index];
  }
  return result;
}

/** 错误信息使用的码点格式（如 `U+001B`）。 */
export function formatForbiddenCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}
