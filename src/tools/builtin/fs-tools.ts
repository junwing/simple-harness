import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { HarnessError } from '../../errors.ts';
import type { JsonSchema, ToolDefinition } from '../../types.ts';
import { normalizeReadPositiveInteger, readTextFileLines } from './text-read.ts';
import { DEFAULT_READ_LIMIT, MAX_READ_LIMIT } from './types.ts';
import {
  assertNotWorkspaceRoot,
  isErrno,
  mapFsError,
  resolveWorkspacePath,
  type ResolvedWorkspacePath,
  type WorkspaceContext,
} from './workspace.ts';

/** 编辑文件允许载入内存的上限；超过后提示模型改用 write_file。 */
const MAX_EDIT_BYTES = 2 * 1024 * 1024;
/** diff 摘要的总行数上限（含 [diff truncated] 标记行）。 */
const MAX_DIFF_LINES = 20;
/** 单行 diff 保留的原始字符数上限；超长行首尾保留、中间标注省略。 */
const MAX_DIFF_LINE_CHARS = 240;
/** diff 摘要的总字节上限，避免单行大文件把上下文撑爆。 */
const MAX_DIFF_BYTES = 4 * 1024;
const MAX_AMBIGUOUS_LINES = 5;
const DIFF_TRUNCATED_MARKER = '[diff truncated]';

const READ_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    offset: { type: 'integer', minimum: 1 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LIMIT },
  },
  required: ['path'],
  additionalProperties: false,
};

const WRITE_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    content: { type: 'string' },
    overwrite: { type: 'boolean' },
  },
  required: ['path', 'content'],
  additionalProperties: false,
};

const EDIT_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    oldString: { type: 'string', minLength: 1 },
    newString: { type: 'string' },
    replaceAll: { type: 'boolean' },
  },
  required: ['path', 'oldString', 'newString'],
  additionalProperties: false,
};

const DELETE_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
  },
  required: ['path'],
  additionalProperties: false,
};

/** 创建文件工具集的选项。 */
export interface FileToolsOptions {
  /** 单次 read_file 输出的最大字节数。 */
  maxReadBytes: number;
  /** 单次 read_file 未传 limit 时的默认读取行数；默认 1000，上限 2000。 */
  readDefaultLimit?: number;
}

interface ReadFileInput {
  path: string;
  offset?: number;
  limit?: number;
}

interface WriteFileInput {
  path: string;
  content: string;
  overwrite?: boolean;
}

interface EditFileInput {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

interface DeleteFileInput {
  path: string;
}

interface WriteFileResult {
  path: string;
  bytes: number;
  lines: number;
  created: boolean;
}

interface EditFileResult {
  path: string;
  replacements: number;
  lines: number[];
  diff: string;
}

interface DeleteFileResult {
  path: string;
  deleted: true;
}

/**
 * 创建四个文件工具，返回顺序固定为 read_file、write_file、edit_file、delete_file。
 * 所有路径都经过工作区围栏解析，失败统一抛 HarnessError，取消则抛 AbortError。
 */
export function createFileTools(
  workspace: WorkspaceContext,
  options: FileToolsOptions,
): ToolDefinition[] {
  return [
    createReadFileTool(workspace, options),
    createWriteFileTool(workspace),
    createEditFileTool(workspace),
    createDeleteFileTool(workspace),
  ];
}

function createReadFileTool(
  workspace: WorkspaceContext,
  options: FileToolsOptions,
): ToolDefinition<ReadFileInput, string> {
  const defaultLimit = Math.min(
    normalizeReadPositiveInteger(options.readDefaultLimit, DEFAULT_READ_LIMIT),
    MAX_READ_LIMIT,
  );
  return {
    name: 'read_file',
    description:
      `Read a UTF-8 text file from the workspace and return it with 1-based line numbers. Empty files return an empty string. Supports offset/limit (default ${defaultLimit} lines, max ${MAX_READ_LIMIT}); long output is truncated at a byte limit with a next-offset hint. NUL bytes in the read data are rejected as binary.`,
    inputSchema: READ_FILE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      const offset = normalizeReadPositiveInteger(input.offset, 1);
      const limit = Math.min(normalizeReadPositiveInteger(input.limit, defaultLimit), MAX_READ_LIMIT);
      const resolved = await resolveWorkspacePath(workspace, input.path);
      await assertReadableFile(resolved, input.path);
      return readTextFileLines({
        absolute: resolved.absolute,
        displayPath: resolved.relative,
        offset,
        limit,
        maxReadBytes: options.maxReadBytes,
        errorCodes: READ_ERROR_CODES,
      });
    },
  };
}

function createWriteFileTool(
  workspace: WorkspaceContext,
): ToolDefinition<WriteFileInput, WriteFileResult> {
  return {
    name: 'write_file',
    description:
      'Create or overwrite a UTF-8 text file in the workspace. Missing parent directories are created automatically. Fails if the target already exists unless overwrite is true; content with NUL bytes is rejected.',
    inputSchema: WRITE_FILE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      return runWriteFile(workspace, input, context.signal);
    },
  };
}

function createEditFileTool(
  workspace: WorkspaceContext,
): ToolDefinition<EditFileInput, EditFileResult> {
  return {
    name: 'edit_file',
    description:
      'Replace exact literal text in a UTF-8 text file in the workspace. Fails when oldString is missing or matches more than once unless replaceAll is true; existing line endings and BOM are preserved.',
    inputSchema: EDIT_FILE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      return runEditFile(workspace, input, context.signal);
    },
  };
}

function createDeleteFileTool(
  workspace: WorkspaceContext,
): ToolDefinition<DeleteFileInput, DeleteFileResult> {
  return {
    name: 'delete_file',
    description:
      'Delete a regular file in the workspace. Fails if the path does not exist, is a directory, or is a symbolic link.',
    inputSchema: DELETE_FILE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      return runDeleteFile(workspace, input, context.signal);
    },
  };
}

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

const READ_ERROR_CODES = {
  binary: 'TOOL_BINARY_FILE',
  offsetOutOfRange: 'TOOL_OFFSET_OUT_OF_RANGE',
};

async function assertReadableFile(
  resolved: ResolvedWorkspacePath,
  inputPath: string,
): Promise<void> {
  let info: Stats;
  try {
    info = await stat(resolved.absolute);
  } catch (error) {
    throw mapFsError(error, inputPath);
  }
  if (info.isDirectory()) {
    throw new HarnessError(`Path is a directory, not a file: ${inputPath}`, {
      code: 'TOOL_NOT_FILE',
    });
  }
  if (!info.isFile()) {
    throw new HarnessError(`Path is not a regular file: ${inputPath}`, {
      code: 'TOOL_NOT_FILE',
    });
  }
}

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

async function runWriteFile(
  workspace: WorkspaceContext,
  input: WriteFileInput,
  signal: AbortSignal | undefined,
): Promise<WriteFileResult> {
  let resolved = await resolveWorkspacePath(workspace, input.path, { allowMissing: true });
  if (input.content.includes('\0')) {
    throw new HarnessError('Content contains NUL bytes; only text files are supported', {
      code: 'TOOL_BINARY_FILE',
    });
  }

  const existed = resolved.exists;
  let existingMode: number | undefined;
  if (resolved.exists) {
    const info = await lstatRegularFile(resolved, input.path, 'overwrite');
    if (input.overwrite !== true) {
      throw new HarnessError(
        `File already exists: ${resolved.relative}; set overwrite: true to replace it`,
        { code: 'TOOL_ALREADY_EXISTS' },
      );
    }
    existingMode = info.mode & 0o7777;
  } else {
    await createParentDirectory(resolved, input.path);
    // 创建父目录后重新解析，确认新目录没有把目标路径带出工作区。
    resolved = await resolveWorkspacePath(workspace, input.path, { allowMissing: true });
  }

  signal?.throwIfAborted();
  await writeFileAtomic(resolved.absolute, input.content, existingMode);
  return {
    path: resolved.relative,
    bytes: Buffer.byteLength(input.content, 'utf8'),
    lines: countTextLines(input.content),
    created: !existed,
  };
}

async function createParentDirectory(
  resolved: ResolvedWorkspacePath,
  inputPath: string,
): Promise<void> {
  try {
    await mkdir(path.dirname(resolved.absolute), { recursive: true });
  } catch (error) {
    throw mapFsError(error, inputPath);
  }
}

/** 统计写入内容的行数：与 read_file 的行切分保持一致（以 \n 分行，空内容为 0 行）。 */
function countTextLines(text: string): number {
  if (text === '') return 0;
  let lines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return text.endsWith('\n') ? lines : lines + 1;
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

async function runEditFile(
  workspace: WorkspaceContext,
  input: EditFileInput,
  signal: AbortSignal | undefined,
): Promise<EditFileResult> {
  if (input.oldString === '') {
    throw new HarnessError('oldString must not be empty', { code: 'TOOL_OPERATION_FAILED' });
  }
  const resolved = await resolveWorkspacePath(workspace, input.path);
  const info = await lstatRegularFile(resolved, input.path, 'edit');
  assertEditSize(info.size, resolved.relative);
  const original = await readTextForEdit(resolved);

  const matches = findMatches(original, input.oldString);
  if (matches.length === 0) {
    throw new HarnessError(
      `oldString was not found in ${resolved.relative}; call read_file to verify the exact content`,
      { code: 'TOOL_EDIT_NOT_FOUND' },
    );
  }
  const matchedLines = matchLineNumbers(original, matches);
  const replaceAll = input.replaceAll === true;
  if (matches.length > 1 && !replaceAll) {
    const preview = matchedLines.slice(0, MAX_AMBIGUOUS_LINES).join(', ');
    throw new HarnessError(
      `oldString matched ${matches.length} times in ${resolved.relative} (lines ${preview}); provide more context to make it unique or set replaceAll: true`,
      { code: 'TOOL_EDIT_NOT_UNIQUE' },
    );
  }

  const targets = replaceAll ? matches : matches.slice(0, 1);
  const updated = replaceMatches(original, input.oldString, input.newString, targets);
  const diff = buildDiffPreview(
    original,
    updated,
    targets,
    input.oldString.length,
    input.newString.length,
  );

  signal?.throwIfAborted();
  await writeFileAtomic(resolved.absolute, updated, info.mode & 0o7777);
  return {
    path: resolved.relative,
    replacements: targets.length,
    lines: replaceAll ? [...new Set(matchedLines)] : matchedLines.slice(0, 1),
    diff,
  };
}

function assertEditSize(size: number, relative: string): void {
  if (size <= MAX_EDIT_BYTES) return;
  throw new HarnessError(
    `File is too large to edit (${size} bytes exceeds ${MAX_EDIT_BYTES} bytes): ${relative}; use write_file or run_shell instead`,
    { code: 'TOOL_FILE_TOO_LARGE' },
  );
}

async function readTextForEdit(resolved: ResolvedWorkspacePath): Promise<string> {
  let buffer: Buffer;
  try {
    buffer = await readFile(resolved.absolute);
  } catch (error) {
    throw mapFsError(error, resolved.relative);
  }
  assertEditSize(buffer.length, resolved.relative);
  if (buffer.includes(0)) {
    throw new HarnessError(`Cannot edit binary file (contains NUL bytes): ${resolved.relative}`, {
      code: 'TOOL_BINARY_FILE',
    });
  }
  try {
    // ignoreBOM: true 让解码保留 BOM 字符，写回时才能原样保留。
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch (cause) {
    throw new HarnessError(`File is not valid UTF-8 text: ${resolved.relative}`, {
      code: 'TOOL_BINARY_FILE',
      cause,
    });
  }
}

/** 非重叠字面量匹配，返回每个匹配的起始下标。 */
function findMatches(text: string, search: string): number[] {
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const index = text.indexOf(search, from);
    if (index === -1) break;
    positions.push(index);
    from = index + search.length;
  }
  return positions;
}

/** 计算每个匹配起点所在行号（1 起始）；positions 必须升序。 */
function matchLineNumbers(text: string, positions: number[]): number[] {
  const lines: number[] = [];
  let line = 1;
  let cursor = 0;
  for (const position of positions) {
    for (let index = cursor; index < position; index += 1) {
      if (text.charCodeAt(index) === 10) line += 1;
    }
    cursor = position;
    lines.push(line);
  }
  return lines;
}

function replaceMatches(
  text: string,
  search: string,
  replacement: string,
  positions: number[],
): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const position of positions) {
    parts.push(text.slice(cursor, position), replacement);
    cursor = position + search.length;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

interface DiffEntry {
  kind: '-' | '+';
  lineNo: number;
  text: string;
}

interface OverlappingLine {
  lineNo: number;
  text: string;
}

/**
 * 生成变更行的简短 diff：只保留每个替换涉及的行，同一行多次命中去重，
 * 并同时受行数、单行长度与总字节上限约束，超出时追加截断标记。
 */
function buildDiffPreview(
  original: string,
  updated: string,
  positions: number[],
  oldLength: number,
  newLength: number,
): string {
  const entries: DiffEntry[] = [];
  const seenOld = new Set<number>();
  const seenNew = new Set<number>();
  // 匹配位置单调递增，定位器只向前扫描，避免对大量 replaceAll 命中反复从头计数。
  const locateOldLine = createLineNumberLocator(original);
  const locateNewLine = createLineNumberLocator(updated);
  let delta = 0;
  for (const position of positions) {
    for (const line of linesOverlapping(original, position, position + oldLength, locateOldLine)) {
      if (seenOld.has(line.lineNo)) continue;
      seenOld.add(line.lineNo);
      entries.push({ kind: '-', lineNo: line.lineNo, text: displayLine(line.text) });
    }
    const newStart = position + delta;
    if (newLength > 0) {
      for (const line of linesOverlapping(updated, newStart, newStart + newLength, locateNewLine)) {
        if (seenNew.has(line.lineNo)) continue;
        seenNew.add(line.lineNo);
        entries.push({ kind: '+', lineNo: line.lineNo, text: displayLine(line.text) });
      }
    }
    delta += newLength - oldLength;
  }
  return renderDiffEntries(entries);
}

function renderDiffEntries(entries: readonly DiffEntry[]): string {
  const lineLimited = entries.length > MAX_DIFF_LINES;
  const lineBudget = lineLimited ? MAX_DIFF_LINES - 1 : entries.length;
  let truncated = lineLimited;
  const lines: string[] = [];
  let bytes = 0;

  for (let index = 0; index < lineBudget; index += 1) {
    const entry = entries[index];
    if (entry === undefined) break;
    const formatted = `${entry.kind} ${truncateDiffLine(entry.text)}`;
    const addedBytes = Buffer.byteLength(formatted, 'utf8') + (lines.length > 0 ? 1 : 0);
    if (bytes + addedBytes > MAX_DIFF_BYTES) {
      truncated = true;
      break;
    }
    lines.push(formatted);
    bytes += addedBytes;
  }

  if (!truncated) return lines.join('\n');

  const markerBytes = Buffer.byteLength(DIFF_TRUNCATED_MARKER, 'utf8');
  while (lines.length > 0 && bytes + 1 + markerBytes > MAX_DIFF_BYTES) {
    const removed = lines.pop();
    if (removed === undefined) break;
    bytes -= Buffer.byteLength(removed, 'utf8') + (lines.length > 0 ? 1 : 0);
  }
  lines.push(DIFF_TRUNCATED_MARKER);
  return lines.join('\n');
}

function truncateDiffLine(line: string): string {
  if (line.length <= MAX_DIFF_LINE_CHARS) return line;
  const half = Math.floor(MAX_DIFF_LINE_CHARS / 2);
  let headEnd = half;
  if (headEnd > 0 && isHighSurrogate(line.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = line.length - half;
  if (tailStart < line.length && isLowSurrogate(line.charCodeAt(tailStart))) tailStart += 1;
  const omitted = line.length - headEnd - (line.length - tailStart);
  return `${line.slice(0, headEnd)}…[${omitted} chars omitted]…${line.slice(tailStart)}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function displayLine(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** 返回从 index 起递增的「字符下标 → 1 起始行号」定位器。 */
function createLineNumberLocator(text: string): (index: number) => number {
  let cursor = 0;
  let lineNo = 1;
  return (index: number): number => {
    const target = Math.min(Math.max(index, cursor), text.length);
    while (cursor < target) {
      if (text.charCodeAt(cursor) === 10) lineNo += 1;
      cursor += 1;
    }
    return lineNo;
  };
}

/** 返回与字符区间 [start, end) 有重叠的所有完整行及其行号。 */
function linesOverlapping(
  text: string,
  start: number,
  end: number,
  locateLine: (index: number) => number,
): OverlappingLine[] {
  if (end <= start) return [];
  const lines: OverlappingLine[] = [];
  let lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  let lineNo = locateLine(lineStart);
  for (;;) {
    const newlineIndex = text.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
    lines.push({ lineNo, text: text.slice(lineStart, lineEnd) });
    // end - 1 是区间内最后一个字符的下标；换行符不晚于它时说明区间在本行结束。
    if (newlineIndex === -1 || newlineIndex >= end - 1) break;
    lineStart = newlineIndex + 1;
    lineNo += 1;
  }
  return lines;
}

// ---------------------------------------------------------------------------
// delete_file
// ---------------------------------------------------------------------------

async function runDeleteFile(
  workspace: WorkspaceContext,
  input: DeleteFileInput,
  signal: AbortSignal | undefined,
): Promise<DeleteFileResult> {
  const resolved = await resolveWorkspacePath(workspace, input.path);
  assertNotWorkspaceRoot(workspace, resolved, 'delete');
  await lstatRegularFile(resolved, input.path, 'delete');
  signal?.throwIfAborted();
  try {
    await unlink(resolved.absolute);
  } catch (error) {
    throw mapFsError(error, input.path);
  }
  return { path: resolved.relative, deleted: true };
}

// ---------------------------------------------------------------------------
// 共享辅助
// ---------------------------------------------------------------------------

/** 对写/改/删目标做 lstat 校验：拒绝符号链接与非常规文件，返回其 stats。 */
async function lstatRegularFile(
  resolved: ResolvedWorkspacePath,
  inputPath: string,
  action: string,
): Promise<Stats> {
  if (resolved.isSymbolicLink) {
    throw new HarnessError(`Refusing to ${action} a symbolic link: ${inputPath}`, {
      code: 'TOOL_NOT_FILE',
    });
  }
  let info: Stats;
  try {
    info = await lstat(resolved.requested);
  } catch (error) {
    throw mapFsError(error, inputPath);
  }
  if (!info.isFile()) {
    throw new HarnessError(`Path is not a regular file: ${inputPath}`, { code: 'TOOL_NOT_FILE' });
  }
  return info;
}

interface TempFile {
  handle: FileHandle;
  filePath: string;
}

/** 在目标同目录创建唯一临时文件（wx 排他），为后续 rename 原子替换做准备。 */
async function createTempFile(target: string): Promise<TempFile> {
  const dir = path.dirname(target);
  const base = path.basename(target);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const filePath = path.join(dir, `.${base}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      const handle = await open(filePath, 'wx');
      return { handle, filePath };
    } catch (error) {
      if (isErrno(error, 'EEXIST')) continue;
      throw mapFsError(error, target);
    }
  }
  throw new HarnessError(`Failed to create a unique temporary file for ${target}`, {
    code: 'TOOL_OPERATION_FAILED',
  });
}

/** 原子写入：同目录临时文件写完后 rename 覆盖目标，失败时清理临时文件。 */
async function writeFileAtomic(
  target: string,
  content: string,
  mode: number | undefined,
): Promise<void> {
  const temp = await createTempFile(target);
  let handleOpen = true;
  let renamed = false;
  try {
    await temp.handle.writeFile(content, 'utf8');
    // 覆盖已有文件时保留原权限位；新建文件沿用系统默认权限。
    if (mode !== undefined) await temp.handle.chmod(mode);
    await temp.handle.close();
    handleOpen = false;
    await rename(temp.filePath, target);
    renamed = true;
  } catch (error) {
    throw mapFsError(error, target);
  } finally {
    if (handleOpen) await temp.handle.close().catch(() => {});
    if (!renamed) await unlink(temp.filePath).catch(() => {});
  }
}
