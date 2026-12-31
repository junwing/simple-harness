import { randomUUID } from 'node:crypto';
import fs, { closeSync, fstatSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MEMORY_MAX_ENTRIES,
  DEFAULT_MEMORY_MAX_ENTRY_BYTES,
  MAX_MEMORY_MAX_ENTRIES,
  MAX_MEMORY_MAX_ENTRY_BYTES,
} from '../config/validate.ts';
import { HarnessError } from '../errors.ts';
import { isPathInside } from '../tools/builtin/workspace.ts';
import {
  MAX_MEMORY_ID_CHARS,
  MAX_MEMORY_STORE_BYTES,
  MAX_MEMORY_STORE_READ_BYTES,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  codePointLength,
  findForbiddenChar,
  formatForbiddenCodePoint,
  hasForbiddenChars,
  isMemoryKind,
  isMemorySource,
  isValidIsoTimestamp,
  isValidMemoryId,
} from './types.ts';
import type {
  MemoryDeleteEvent,
  MemoryEntry,
  MemoryEvent,
  MemoryKind,
  MemoryRecallInput,
  MemoryRememberInput,
  MemoryScope,
  MemoryUpsertEvent,
  MemoryWriteContext,
} from './types.ts';

const O_NOFOLLOW_FLAG: number = fs.constants.O_NOFOLLOW ?? 0;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i,
  /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{16,}["']?/i,
];

export type InspectMemoryDirResult =
  | { kind: 'ok'; realDir: string }
  | { kind: 'missing'; realPrefix: string; tail: string[] }
  | { kind: 'bad'; reason: 'link' | 'fs' };

export interface FileMemoryStoreOptions {
  scope: MemoryScope;
  dir: string;
  /** `scope === 'project'` 时必填，用于严格子目录校验；user scope 忽略。 */
  projectRoot?: string;
  /** 单条 content UTF-8 字节上限；默认 2048，上限 8192。 */
  maxEntryBytes?: number;
  /** 每个 scope 活动条目上限；默认 200，上限 1000。 */
  maxEntries?: number;
  /** 运行期告警输出；默认输出到 `[memory]` 前缀的 console.warn。 */
  warn?: (message: string) => void;
}

export interface ValidatedRememberFields {
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
}

/**
 * 入队前的纯字段校验：类型、trim 后空值、码点长度、控制字符、字节上限、id 格式与密钥扫描。
 * 与依赖活动集合的存在性 / 容量 / 配额校验分离，工具层可在定位条目之前先调用。
 */
export function validateRememberInput(
  input: MemoryRememberInput,
  maxEntryBytes: number,
): ValidatedRememberFields {
  if (input === null || typeof input !== 'object') {
    throw memoryError('MEMORY_ENTRY_INVALID', '记忆入参必须是对象');
  }
  if (input.id !== undefined && !isValidMemoryId(input.id)) {
    throw memoryError(
      'MEMORY_ENTRY_INVALID',
      `id 格式非法，需匹配 ^m_[A-Za-z0-9-]{1,64}$ 且不超过 ${MAX_MEMORY_ID_CHARS} 字符`,
    );
  }
  return validateRememberFields(input, maxEntryBytes);
}

/**
 * 文件型记忆存储：单个 scope 对应 `<dir>/entries.jsonl` 追加事件日志，
 * 负责回放、索引、进程内写队列、路径围栏与日志告警。
 */
export class FileMemoryStore {
  readonly scope: MemoryScope;
  private readonly dir: string;
  private readonly projectRoot: string | undefined;
  private readonly maxEntryBytes: number;
  private readonly maxEntries: number;
  private readonly warn: (message: string) => void;
  private readonly entries = new Map<string, MemoryEntry>();
  private queueTail: Promise<unknown> = Promise.resolve();
  private fileBytes = 0;
  private needsNewline = false;
  private availableState = true;
  private warned50 = false;
  private warned80 = false;

  constructor(options: FileMemoryStoreOptions) {
    validateStoreOptions(options);
    this.scope = options.scope;
    this.dir = path.resolve(options.dir);
    this.projectRoot =
      options.scope === 'project' ? path.resolve(options.projectRoot as string) : undefined;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MEMORY_MAX_ENTRY_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MEMORY_MAX_ENTRIES;
    this.warn = options.warn ?? ((message) => { console.warn(`[memory] ${message}`); });
  }

  /** `load()` 后该 scope 是否可用；运行期写入阶段安全失败也会置为 false。 */
  get available(): boolean {
    return this.availableState;
  }

  /**
   * 加载并回放 `entries.jsonl`。失败按 3.3 降级为禁用该 scope 并告警，不抛致命错误。
   */
  load(): void {
    this.entries.clear();
    this.fileBytes = 0;
    this.needsNewline = false;
    this.availableState = true;

    const realProjectRoot = this.scope === 'project' ? this.resolveRealProjectRoot() : undefined;
    if (this.scope === 'project' && realProjectRoot === undefined) {
      return;
    }

    const inspected = inspectMemoryDir(this.dir);
    if (inspected.kind === 'bad') {
      this.disableForBadDir(inspected.reason, this.dir);
      return;
    }
    if (inspected.kind === 'missing') {
      // 项目记忆尚不存在时也要检查已存在前缀：祖先符号链接若已逃出 projectRoot，
      // 加载即禁用该 scope，避免后续写入才暴露问题。
      if (
        this.scope === 'project' &&
        (realProjectRoot === undefined || !isPathInside(realProjectRoot, inspected.realPrefix))
      ) {
        this.warn(`[MEMORY_PATH_ESCAPE] 项目记忆目录前缀越出项目根目录，已禁用：${this.dir}`);
        this.availableState = false;
      }
      return;
    }
    const realDir = inspected.realDir;
    if (this.scope === 'project') {
      if (realProjectRoot === undefined || !isStrictProjectSubdir(realProjectRoot, realDir)) {
        this.warn(`[MEMORY_PATH_ESCAPE] 项目记忆目录不在项目根目录的严格子目录内，已禁用：${this.dir}`);
        this.availableState = false;
        return;
      }
    }

    const entriesPath = path.join(realDir, 'entries.jsonl');
    let fd: number;
    try {
      fd = fs.openSync(entriesPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
    } catch (error) {
      if (isErrnoError(error, 'ENOENT')) {
        return;
      }
      if (isErrnoError(error, 'ELOOP')) {
        this.warn(`[MEMORY_PATH_ESCAPE] 记忆文件为符号链接，已禁用：${entriesPath}`);
        this.availableState = false;
        return;
      }
      this.warn(
        `[MEMORY_SCOPE_DISABLED] 读取记忆文件失败，已禁用 scope：${entriesPath}（${errorMessage(error)}）`,
      );
      this.availableState = false;
      return;
    }

    let text: string;
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) {
        this.warn(`[MEMORY_PATH_ESCAPE] 记忆文件不是普通文件，已禁用：${entriesPath}`);
        this.availableState = false;
        return;
      }
      if (info.size > MAX_MEMORY_STORE_READ_BYTES) {
        this.warn(
          `[MEMORY_STORE_OVERSIZED] 记忆文件超过 ${MAX_MEMORY_STORE_READ_BYTES} 字节读取硬上限，已禁用 scope：${entriesPath}`,
        );
        this.availableState = false;
        return;
      }
      this.fileBytes = info.size;
      text = readFileSync(fd, 'utf8');
    } catch (error) {
      this.warn(
        `[MEMORY_SCOPE_DISABLED] 读取记忆文件失败，已禁用 scope：${entriesPath}（${errorMessage(error)}）`,
      );
      this.availableState = false;
      return;
    } finally {
      closeSync(fd);
    }

    this.needsNewline = text.length > 0 && !text.endsWith('\n');
    this.replay(text, entriesPath);
    this.checkNearLimit();
  }

  listActive(): MemoryEntry[] {
    return [...this.entries.values()];
  }

  get(id: string): MemoryEntry | undefined {
    return this.entries.get(id);
  }

  /** 在当前 scope 的活动条目中按条件过滤、匹配与排序。 */
  recall(input: MemoryRecallInput = {}): MemoryEntry[] {
    if (input.scope !== undefined && input.scope !== this.scope) {
      return [];
    }
    return selectMemoryEntries([...this.entries.values()], input);
  }

  /**
   * 新建或整体覆盖更新一条记忆；纯字段校验与密钥扫描在入队前完成，
   * 存在性 / 容量 / 配额校验与追加写入在写队列任务内基于最新状态执行。
   */
  async remember(input: MemoryRememberInput, context: MemoryWriteContext): Promise<MemoryEntry> {
    const fields = validateRememberInput(input, this.maxEntryBytes);
    const updateId = input.id;

    return this.enqueue(async () => {
      context.signal?.throwIfAborted();
      const now = new Date().toISOString();
      let entry: MemoryEntry;
      if (updateId !== undefined) {
        const existing = this.entries.get(updateId);
        if (existing === undefined) {
          throw memoryError('MEMORY_ENTRY_NOT_FOUND', `未找到要更新的记忆：${updateId}`);
        }
        entry = {
          id: updateId,
          scope: this.scope,
          kind: fields.kind,
          title: fields.title,
          content: fields.content,
          tags: fields.tags,
          createdAt: existing.createdAt,
          updatedAt: now,
          source: { sessionId: context.sessionId },
        };
      } else {
        if (this.entries.size >= this.maxEntries) {
          throw memoryError(
            'MEMORY_LIMIT_REACHED',
            `作用域 ${this.scope} 已达到活动条目上限 ${this.maxEntries}，请先使用 memory__forget 删除不再需要的条目`,
          );
        }
        entry = {
          id: `m_${randomUUID()}`,
          scope: this.scope,
          kind: fields.kind,
          title: fields.title,
          content: fields.content,
          tags: fields.tags,
          createdAt: now,
          updatedAt: now,
          source: { sessionId: context.sessionId },
        };
      }
      const event: MemoryUpsertEvent = {
        type: 'upsert',
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        content: entry.content,
        tags: [...entry.tags],
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        source: { sessionId: entry.source.sessionId },
      };
      const chunk = this.buildChunk(event);
      const appendBytes = Buffer.byteLength(chunk, 'utf8');
      this.assertAppendLimits(appendBytes, true);
      this.appendChunk(chunk);
      this.entries.set(entry.id, entry);
      this.checkNearLimit();
      return entry;
    });
  }

  /**
   * 软删除一条记忆：只追加 delete 事件；不受 4 MiB 软配额限制，但仍受 32 MiB 硬上限约束。
   */
  async forget(id: string, context: MemoryWriteContext): Promise<MemoryEntry> {
    if (typeof id !== 'string' || !isValidMemoryId(id)) {
      throw memoryError(
        'MEMORY_ENTRY_INVALID',
        `id 格式非法，需匹配 ^m_[A-Za-z0-9-]{1,64}$ 且不超过 ${MAX_MEMORY_ID_CHARS} 字符`,
      );
    }
    return this.enqueue(async () => {
      context.signal?.throwIfAborted();
      const existing = this.entries.get(id);
      if (existing === undefined) {
        throw memoryError('MEMORY_ENTRY_NOT_FOUND', `未找到要删除的记忆：${id}`);
      }
      const event: MemoryDeleteEvent = {
        type: 'delete',
        id,
        updatedAt: new Date().toISOString(),
        source: { sessionId: context.sessionId },
      };
      const chunk = this.buildChunk(event);
      const appendBytes = Buffer.byteLength(chunk, 'utf8');
      this.assertAppendLimits(appendBytes, false);
      this.appendChunk(chunk);
      this.entries.delete(id);
      this.checkNearLimit();
      return existing;
    });
  }

  private buildChunk(event: MemoryEvent): string {
    const prefix = this.needsNewline ? '\n' : '';
    return `${prefix}${JSON.stringify(event)}\n`;
  }

  private assertAppendLimits(appendBytes: number, enforceSoftQuota: boolean): void {
    const nextBytes = this.fileBytes + appendBytes;
    if (nextBytes > MAX_MEMORY_STORE_READ_BYTES) {
      throw memoryError(
        'MEMORY_STORE_HARD_LIMIT',
        `作用域 ${this.scope} 的记忆文件将超过 ${MAX_MEMORY_STORE_READ_BYTES} 字节硬上限，请按设计文档 10.4.1 手工压缩 entries.jsonl 后再写入`,
      );
    }
    if (enforceSoftQuota && nextBytes > MAX_MEMORY_STORE_BYTES) {
      throw memoryError(
        'MEMORY_STORE_TOO_LARGE',
        `作用域 ${this.scope} 的记忆文件将超过 ${MAX_MEMORY_STORE_BYTES} 字节软配额，请按设计文档 10.4.1 手工压缩（memory__forget 只追加删除事件，不会减小文件体积）`,
      );
    }
  }

  private appendChunk(chunk: string): void {
    const realDir = this.resolveWritableRealDir();
    const entriesPath = path.join(realDir, 'entries.jsonl');
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NOFOLLOW_FLAG;
    let fd: number;
    try {
      fd = fs.openSync(entriesPath, flags, 0o600);
    } catch (error) {
      if (isErrnoError(error, 'ELOOP')) {
        this.warn(`[MEMORY_PATH_ESCAPE] 记忆文件为符号链接，已禁用 scope：${entriesPath}`);
        this.availableState = false;
        throw memoryError('MEMORY_PATH_ESCAPE', `记忆文件为符号链接：${entriesPath}`, error);
      }
      throw memoryError('MEMORY_STORE_IO_FAILED', `打开记忆文件失败：${entriesPath}`, error);
    }

    try {
      let info;
      try {
        info = fs.fstatSync(fd);
      } catch (error) {
        throw memoryError('MEMORY_STORE_IO_FAILED', `检查记忆文件失败：${entriesPath}`, error);
      }
      if (!info.isFile()) {
        this.warn(`[MEMORY_PATH_ESCAPE] 记忆文件不是普通文件，已禁用 scope：${entriesPath}`);
        this.availableState = false;
        throw memoryError('MEMORY_PATH_ESCAPE', `记忆文件不是普通文件：${entriesPath}`);
      }

      const buffer = Buffer.from(chunk, 'utf8');
      let offset = 0;
      try {
        while (offset < buffer.length) {
          const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
          if (written === 0) {
            throw new Error('writeSync returned 0');
          }
          offset += written;
        }
      } catch (error) {
        this.syncFileBytesAfterFailure(fd, offset > 0);
        throw memoryError('MEMORY_STORE_IO_FAILED', `写入记忆文件失败：${entriesPath}`, error);
      }
      this.fileBytes += buffer.length;
      this.needsNewline = false;
    } finally {
      closeSync(fd);
    }
  }

  private syncFileBytesAfterFailure(fd: number, wrotePartial: boolean): void {
    try {
      this.fileBytes = fs.fstatSync(fd).size;
    } catch {
      // fstat 也失败时保留旧账值，避免错误处理覆盖原始写入失败。
    }
    if (wrotePartial) {
      this.needsNewline = true;
    }
  }

  private resolveWritableRealDir(): string {
    const realProjectRoot = this.scope === 'project' ? this.resolveRealProjectRoot() : undefined;
    if (this.scope === 'project' && realProjectRoot === undefined) {
      throw memoryError('MEMORY_STORE_IO_FAILED', '项目根目录无法解析，项目记忆 scope 不可用');
    }

    const inspected = inspectMemoryDir(this.dir);
    if (inspected.kind === 'bad') {
      this.throwBadDirectory(inspected.reason, this.dir);
    }
    if (inspected.kind === 'ok') {
      this.assertProjectDirectory(realProjectRoot, inspected.realDir);
      return inspected.realDir;
    }

    if (this.scope === 'project') {
      const root = realProjectRoot as string;
      if (!isPathInside(root, inspected.realPrefix)) {
        this.disableForPathEscape(`项目记忆目录前缀越出项目根目录：${inspected.realPrefix}`);
      }
      const candidate = path.join(inspected.realPrefix, ...inspected.tail);
      if (!isPathInside(root, candidate) || candidate === root) {
        this.disableForPathEscape(`项目记忆目录必须是项目根目录的严格子目录：${this.dir}`);
      }
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      } catch (error) {
        throw memoryError('MEMORY_STORE_IO_FAILED', `创建记忆目录失败：${this.dir}`, error);
      }
      const rechecked = inspectMemoryDir(this.dir);
      if (rechecked.kind === 'bad') {
        this.throwBadDirectory(rechecked.reason, this.dir);
      }
      if (rechecked.kind === 'missing') {
        throw memoryError('MEMORY_STORE_IO_FAILED', `创建记忆目录失败：${this.dir}`);
      }
      this.assertProjectDirectory(root, rechecked.realDir);
      return rechecked.realDir;
    }

    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw memoryError('MEMORY_STORE_IO_FAILED', `创建记忆目录失败：${this.dir}`, error);
    }
    const rechecked = inspectMemoryDir(this.dir);
    if (rechecked.kind === 'bad') {
      this.throwBadDirectory(rechecked.reason, this.dir);
    }
    if (rechecked.kind === 'missing') {
      throw memoryError('MEMORY_STORE_IO_FAILED', `创建记忆目录失败：${this.dir}`);
    }
    return rechecked.realDir;
  }

  private resolveRealProjectRoot(): string | undefined {
    const resolved = path.resolve(this.projectRoot as string);
    try {
      const real = realpathSync(resolved);
      if (!statSync(real).isDirectory()) {
        this.warn(`[MEMORY_SCOPE_DISABLED] 项目根目录不是目录，已禁用项目记忆 scope：${resolved}`);
        this.availableState = false;
        return undefined;
      }
      return real;
    } catch (error) {
      this.warn(
        `[MEMORY_SCOPE_DISABLED] 项目根目录无法解析，已禁用项目记忆 scope：${resolved}（${errorMessage(error)}）`,
      );
      this.availableState = false;
      return undefined;
    }
  }

  private assertProjectDirectory(
    realProjectRoot: string | undefined,
    realDir: string,
  ): void {
    if (this.scope !== 'project') {
      return;
    }
    if (realProjectRoot === undefined || !isStrictProjectSubdir(realProjectRoot, realDir)) {
      this.disableForPathEscape(`项目记忆目录必须是项目根目录的严格子目录：${this.dir}`);
    }
  }

  private disableForPathEscape(message: string): never {
    this.warn(`[MEMORY_PATH_ESCAPE] ${message}`);
    this.availableState = false;
    throw memoryError('MEMORY_PATH_ESCAPE', message);
  }

  private throwBadDirectory(reason: 'link' | 'fs', dir: string): never {
    if (reason === 'link') {
      this.warn(`[MEMORY_PATH_ESCAPE] 记忆目录为坏链接或指向非目录，已禁用：${dir}`);
      this.availableState = false;
      throw memoryError('MEMORY_PATH_ESCAPE', `记忆目录路径逃逸或为坏链接：${dir}`);
    }
    this.warn(`[MEMORY_SCOPE_DISABLED] 记忆目录不是目录或不可访问，已禁用：${dir}`);
    this.availableState = false;
    throw memoryError('MEMORY_STORE_IO_FAILED', `记忆目录不是目录或不可访问：${dir}`);
  }

  /** 加载阶段的 bad 目录处理：只告警并禁用，不抛工具错误。 */
  private disableForBadDir(reason: 'link' | 'fs', dir: string): void {
    if (reason === 'link') {
      this.warn(`[MEMORY_PATH_ESCAPE] 记忆目录为坏链接或指向非目录，已禁用：${dir}`);
    } else {
      this.warn(`[MEMORY_SCOPE_DISABLED] 记忆目录不是目录或不可访问，已禁用：${dir}`);
    }
    this.availableState = false;
  }

  private checkNearLimit(): void {
    if (this.fileBytes * 5 >= MAX_MEMORY_STORE_BYTES * 4) {
      if (!this.warned80) {
        this.warned80 = true;
        this.warned50 = true;
        this.warnNearLimit();
      }
      return;
    }
    if (this.fileBytes * 2 >= MAX_MEMORY_STORE_BYTES) {
      if (!this.warned50) {
        this.warned50 = true;
        this.warnNearLimit();
      }
    }
  }

  private warnNearLimit(): void {
    this.warn(
      `[MEMORY_STORE_NEAR_LIMIT] ${this.scope} entries.jsonl 已使用 ${this.fileBytes} / ${MAX_MEMORY_STORE_BYTES} 字节`,
    );
  }

  private replay(text: string, filePath: string): void {
    const lines = text.split('\n');
    let unsafeLineCount = 0;
    let firstUnsafeLine: number | undefined;
    for (let index = 0; index < lines.length; index += 1) {
      const rawLine = lines[index] ?? '';
      const lineNumber = index + 1;
      if (rawLine.trim() === '') {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        this.warn(`[MEMORY_ENTRY_SKIPPED] ${filePath}:${lineNumber} 不是合法 JSON`);
        continue;
      }
      const result = parseReplayRecord(parsed);
      if (!result.ok) {
        this.warn(`[MEMORY_ENTRY_SKIPPED] ${filePath}:${lineNumber} ${result.reason}`);
        continue;
      }
      const event = result.event;
      if (event.type === 'upsert') {
        if (recordHasUnsafeChars(event)) {
          unsafeLineCount += 1;
          firstUnsafeLine ??= lineNumber;
        }
        const existing = this.entries.get(event.id);
        this.entries.set(event.id, {
          id: event.id,
          scope: this.scope,
          kind: event.kind,
          title: event.title,
          content: event.content,
          tags: [...event.tags],
          createdAt: existing !== undefined ? existing.createdAt : event.createdAt,
          updatedAt: event.updatedAt,
          source: { sessionId: event.source.sessionId },
        });
      } else {
        this.entries.delete(event.id);
      }
    }
    if (unsafeLineCount > 0) {
      this.warn(
        `[MEMORY_ENTRY_UNSAFE_CHARS] ${filePath}: ${unsafeLineCount} 行含被禁控制字符，输出时转义显示（首行第 ${firstUnsafeLine} 行）`,
      );
    }
  }

  private enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.queueTail.then(task);
    this.queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function validateRememberFields(
  input: MemoryRememberInput,
  maxEntryBytes: number,
): ValidatedRememberFields {
  if (!isMemoryKind(input.kind)) {
    throw memoryError('MEMORY_ENTRY_INVALID', 'kind 必须是 preference / fact / decision / lesson 之一');
  }

  if (typeof input.title !== 'string') {
    throw memoryError('MEMORY_ENTRY_INVALID', 'title 必须是字符串');
  }
  const title = input.title.trim();
  if (title === '') {
    throw memoryError('MEMORY_ENTRY_INVALID', 'title 不能为空');
  }
  if (codePointLength(title) > MAX_MEMORY_TITLE_CHARS) {
    throw memoryError(
      'MEMORY_ENTRY_INVALID',
      `title 超过 ${MAX_MEMORY_TITLE_CHARS} 个字符上限`,
    );
  }
  const titleHit = findForbiddenChar(title);
  if (titleHit !== undefined) {
    throw memoryError(
      'MEMORY_ENTRY_INVALID',
      `title 含被禁控制字符 ${formatForbiddenCodePoint(titleHit.codePoint)}`,
    );
  }

  if (typeof input.content !== 'string') {
    throw memoryError('MEMORY_ENTRY_INVALID', 'content 必须是字符串');
  }
  const content = input.content.trim();
  if (content === '') {
    throw memoryError('MEMORY_ENTRY_INVALID', 'content 不能为空');
  }
  const contentHit = findForbiddenChar(content, { allowNewlines: true });
  if (contentHit !== undefined) {
    throw memoryError(
      'MEMORY_ENTRY_INVALID',
      `content 含被禁控制字符 ${formatForbiddenCodePoint(contentHit.codePoint)}`,
    );
  }
  const contentBytes = Buffer.byteLength(content, 'utf8');
  if (contentBytes > maxEntryBytes) {
    throw memoryError(
      'MEMORY_ENTRY_INVALID',
      `content 超过 ${maxEntryBytes} 字节上限（当前 ${contentBytes} 字节），请精简后重试`,
    );
  }

  const rawTags: unknown = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(rawTags)) {
    throw memoryError('MEMORY_ENTRY_INVALID', 'tags 必须是字符串数组');
  }
  const tags: string[] = [];
  for (const rawTag of rawTags) {
    if (typeof rawTag !== 'string') {
      throw memoryError('MEMORY_ENTRY_INVALID', 'tags 必须全部为字符串');
    }
    const tag = rawTag.trim();
    if (tag === '') {
      throw memoryError('MEMORY_ENTRY_INVALID', 'tags 不能包含空标签');
    }
    if (codePointLength(tag) > MAX_MEMORY_TAG_CHARS) {
      throw memoryError(
        'MEMORY_ENTRY_INVALID',
        `tags 单项超过 ${MAX_MEMORY_TAG_CHARS} 个字符上限`,
      );
    }
    const tagHit = findForbiddenChar(tag);
    if (tagHit !== undefined) {
      throw memoryError(
        'MEMORY_ENTRY_INVALID',
        `tags 含被禁控制字符 ${formatForbiddenCodePoint(tagHit.codePoint)}`,
      );
    }
    if (!tags.includes(tag)) {
      tags.push(tag);
    }
  }
  if (tags.length > MAX_MEMORY_TAGS) {
    throw memoryError('MEMORY_ENTRY_INVALID', `tags 最多允许 ${MAX_MEMORY_TAGS} 项`);
  }

  const secretText = `${title}\n${content}\n${tags.join(' ')}`;
  if (SECRET_PATTERNS.some((pattern) => pattern.test(secretText))) {
    throw memoryError('MEMORY_SECRET_REJECTED', '记忆内容疑似包含凭据，请去掉凭据后改写重试');
  }
  return { kind: input.kind, title, content, tags };
}

interface ReplayParseSuccess {
  ok: true;
  event: MemoryEvent;
}

interface ReplayParseFailure {
  ok: false;
  reason: string;
}

export function parseReplayRecord(value: unknown): ReplayParseSuccess | ReplayParseFailure {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: '记录不是对象' };
  }
  const record = value as Record<string, unknown>;
  if (record.type !== 'upsert' && record.type !== 'delete') {
    return { ok: false, reason: `未知事件类型 "${String(record.type)}"` };
  }
  if (!isValidMemoryId(record.id)) {
    return { ok: false, reason: 'id 格式非法' };
  }
  if (!isValidIsoTimestamp(record.updatedAt)) {
    return { ok: false, reason: 'updatedAt 不是合法 ISO 时间戳' };
  }
  if (!isMemorySource(record.source)) {
    return { ok: false, reason: 'source.sessionId 不是字符串' };
  }
  if (record.type === 'delete') {
    return {
      ok: true,
      event: {
        type: 'delete',
        id: record.id,
        updatedAt: record.updatedAt,
        source: { sessionId: record.source.sessionId },
      },
    };
  }
  if (!isMemoryKind(record.kind)) {
    return { ok: false, reason: 'kind 不在枚举内' };
  }
  if (!isValidIsoTimestamp(record.createdAt)) {
    return { ok: false, reason: 'createdAt 不是合法 ISO 时间戳' };
  }
  if (typeof record.title !== 'string') {
    return { ok: false, reason: 'title 不是字符串' };
  }
  const title = record.title.trim();
  if (title === '' || codePointLength(title) > MAX_MEMORY_TITLE_CHARS) {
    return { ok: false, reason: 'title 为空或超过长度上限' };
  }
  if (typeof record.content !== 'string') {
    return { ok: false, reason: 'content 不是字符串' };
  }
  const content = record.content.trim();
  if (content === '') {
    return { ok: false, reason: 'content 为空' };
  }
  const tags: string[] = [];
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags)) {
      return { ok: false, reason: 'tags 不是合法数组' };
    }
    const seenTags = new Set<string>();
    for (const rawTag of record.tags) {
      if (typeof rawTag !== 'string') {
        return { ok: false, reason: 'tags 项不是字符串' };
      }
      const tag = rawTag.trim();
      if (tag === '' || codePointLength(tag) > MAX_MEMORY_TAG_CHARS) {
        return { ok: false, reason: 'tags 项为空或超过长度上限' };
      }
      if (!seenTags.has(tag)) {
        seenTags.add(tag);
        tags.push(tag);
      }
    }
    // 与写入路径统一：先逐项校验并去重，再按去重后的数量判定上限。
    if (tags.length > MAX_MEMORY_TAGS) {
      return { ok: false, reason: 'tags 去重后超过数量上限' };
    }
  }
  return {
    ok: true,
    event: {
      type: 'upsert',
      id: record.id,
      kind: record.kind,
      title,
      content,
      tags,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      source: { sessionId: record.source.sessionId },
    },
  };
}

function recordHasUnsafeChars(event: MemoryUpsertEvent): boolean {
  if (hasForbiddenChars(event.title)) {
    return true;
  }
  if (hasForbiddenChars(event.content, { allowNewlines: true })) {
    return true;
  }
  return event.tags.some((tag) => hasForbiddenChars(tag));
}

/** 过滤、匹配与排序召回候选；无 query 与有 query 共用同一排序口径。 */
export function selectMemoryEntries(
  entries: readonly MemoryEntry[],
  input: MemoryRecallInput = {},
): MemoryEntry[] {
  const query = input.query?.trim() ?? '';
  const normalizedQuery = query.toLowerCase();
  const keywords = normalizedQuery === '' ? [] : normalizedQuery.split(/\s+/).filter((k) => k !== '');
  const queryTags = normalizeQueryTags(input.tags);
  const scored: Array<{ entry: MemoryEntry; score: number }> = [];

  for (const entry of entries) {
    if (input.scope !== undefined && entry.scope !== input.scope) {
      continue;
    }
    if (input.kind !== undefined && entry.kind !== input.kind) {
      continue;
    }
    if (queryTags.length > 0) {
      const entryTags = entry.tags.map((tag) => tag.toLowerCase());
      if (!queryTags.every((tag) => entryTags.includes(tag))) {
        continue;
      }
    }
    let score = 0;
    if (normalizedQuery !== '') {
      if (normalizedQuery === entry.id.toLowerCase()) {
        score += 1000;
      }
      const title = entry.title.toLowerCase();
      const content = entry.content.toLowerCase();
      const tags = entry.tags.map((tag) => tag.toLowerCase());
      for (const keyword of keywords) {
        if (title.includes(keyword)) {
          score += 10;
        }
        if (tags.some((tag) => tag.includes(keyword))) {
          score += 5;
        }
        if (content.includes(keyword)) {
          score += 1;
        }
      }
      if (score === 0) {
        continue;
      }
    }
    scored.push({ entry, score });
  }

  scored.sort((left, right) => {
    if (left.score !== right.score) {
      return right.score - left.score;
    }
    if (left.entry.updatedAt !== right.entry.updatedAt) {
      return left.entry.updatedAt < right.entry.updatedAt ? 1 : -1;
    }
    if (left.entry.scope !== right.entry.scope) {
      return left.entry.scope === 'project' ? -1 : 1;
    }
    if (left.entry.id !== right.entry.id) {
      return left.entry.id < right.entry.id ? -1 : 1;
    }
    return 0;
  });

  const ordered = scored.map((item) => item.entry);
  if (input.limit !== undefined) {
    return ordered.slice(0, Math.max(0, input.limit));
  }
  return ordered;
}

function normalizeQueryTags(tags: readonly string[] | undefined): string[] {
  if (tags === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === '' || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * 逐段 lstat 并解析符号链接，返回三态结果；坏链接不会被当作 missing 尾段拼回。
 * 与配置层 inspectMemoryPath 独立实现但口径一致，由共享 fixture 保证。
 */
export function inspectMemoryDir(input: string): InspectMemoryDirResult {
  const resolved = path.resolve(input);
  const root = path.parse(resolved).root;
  let realPrefix: string;
  try {
    realPrefix = realpathSync(root);
  } catch {
    return { kind: 'bad', reason: 'fs' };
  }
  const segments = resolved
    .slice(root.length)
    .split(path.sep)
    .filter((segment) => segment !== '');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    const candidate = path.join(realPrefix, segment);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (isErrnoError(error, 'ENOENT')) {
        return { kind: 'missing', realPrefix, tail: segments.slice(index) };
      }
      return { kind: 'bad', reason: 'fs' };
    }
    if (stats.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(candidate);
        if (!statSync(target).isDirectory()) {
          return { kind: 'bad', reason: 'link' };
        }
      } catch {
        return { kind: 'bad', reason: 'link' };
      }
      realPrefix = target;
      continue;
    }
    if (!stats.isDirectory()) {
      return { kind: 'bad', reason: 'fs' };
    }
    try {
      realPrefix = realpathSync(candidate);
    } catch {
      return { kind: 'bad', reason: 'fs' };
    }
  }
  return { kind: 'ok', realDir: realPrefix };
}

function isStrictProjectSubdir(realProjectRoot: string, realDir: string): boolean {
  return isPathInside(realProjectRoot, realDir) && realDir !== realProjectRoot;
}

function validateStoreOptions(options: FileMemoryStoreOptions): void {
  if (options === null || typeof options !== 'object') {
    throw memoryError('MEMORY_INVALID_OPTIONS', 'FileMemoryStore 需要 options 对象');
  }
  if (options.scope !== 'user' && options.scope !== 'project') {
    throw memoryError('MEMORY_INVALID_OPTIONS', `scope 必须是 user 或 project，实际为 ${String(options.scope)}`);
  }
  if (typeof options.dir !== 'string' || options.dir.trim() === '') {
    throw memoryError('MEMORY_INVALID_OPTIONS', 'dir 必须是非空字符串');
  }
  if (
    options.scope === 'project' &&
    (typeof options.projectRoot !== 'string' || options.projectRoot.trim() === '')
  ) {
    throw memoryError('MEMORY_INVALID_OPTIONS', 'scope 为 project 时必须提供非空 projectRoot');
  }
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MEMORY_MAX_ENTRY_BYTES;
  if (
    !Number.isInteger(maxEntryBytes) ||
    maxEntryBytes < 1 ||
    maxEntryBytes > MAX_MEMORY_MAX_ENTRY_BYTES
  ) {
    throw memoryError(
      'MEMORY_INVALID_OPTIONS',
      `maxEntryBytes 必须是 1–${MAX_MEMORY_MAX_ENTRY_BYTES} 的整数，实际为 ${String(options.maxEntryBytes)}`,
    );
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MEMORY_MAX_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_MEMORY_MAX_ENTRIES) {
    throw memoryError(
      'MEMORY_INVALID_OPTIONS',
      `maxEntries 必须是 1–${MAX_MEMORY_MAX_ENTRIES} 的整数，实际为 ${String(options.maxEntries)}`,
    );
  }
}

function memoryError(code: string, message: string, cause?: unknown): HarnessError {
  return new HarnessError(message, cause === undefined ? { code } : { code, cause });
}

function isErrnoError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
