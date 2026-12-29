import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { HarnessError } from '../../errors.ts';
import { mapFsError } from './workspace.ts';

const READ_CHUNK_BYTES = 64 * 1024;

/** 行式读取的错误码集合；技能读取与 read_file 共用流式实现，仅错误码不同。 */
export interface TextReadErrorCodes {
  binary: string;
  offsetOutOfRange: string;
}

export interface ReadLimits {
  offset: number;
  limit: number;
  maxReadBytes: number;
}

export interface ReadTextFileOptions extends ReadLimits {
  absolute: string;
  displayPath: string;
  errorCodes: TextReadErrorCodes;
}

interface ReadState extends ReadLimits {
  output: string;
  outputBytes: number;
  emittedCount: number;
  firstEmittedLine: number;
  lastEmittedLine: number;
  totalLines: number;
  /** offset 之前的未终止片段被流式丢弃时为 true，EOF 时需补计一次行数。 */
  discardedUnterminated: boolean;
  stopped: boolean;
  truncation: 'none' | 'lines' | 'bytes' | 'line-truncated';
  nextOffset: number;
}

/** 按行号输出格式读取文本文件内容，供 read_file 与 skill__read_file 复用。 */
export async function readTextFileLines(options: ReadTextFileOptions): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(options.absolute, 'r');
  } catch (error) {
    throw mapFsError(error, options.displayPath);
  }
  try {
    return await streamFileLines(handle, options);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * 行式读取 offset / limit 归一化：仅接受正整数，undefined、小数等一律回退 fallback。
 * 与 process.ts 的 normalizePositiveInteger（会对任意有限正数 floor）语义不同。
 */
export function normalizeReadPositiveInteger(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isInteger(value) || value < 1) return fallback;
  return value;
}

function createReadState(limits: ReadLimits): ReadState {
  return {
    ...limits,
    output: '',
    outputBytes: 0,
    emittedCount: 0,
    firstEmittedLine: 0,
    lastEmittedLine: 0,
    totalLines: 0,
    discardedUnterminated: false,
    stopped: false,
    truncation: 'none',
    nextOffset: 0,
  };
}

/**
 * 按块读取并用严格 UTF-8 解码器流式拆行；只保留 offset 之后、limit 与字节预算内的行，
 * 避免把整个大文件载入内存。
 */
async function streamFileLines(
  handle: FileHandle,
  options: ReadTextFileOptions,
): Promise<string> {
  const { displayPath, errorCodes } = options;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const state = createReadState(options);
  let position = 0;
  let pending = '';

  for (;;) {
    let bytesRead: number;
    try {
      const result = await handle.read(buffer, 0, READ_CHUNK_BYTES, position);
      bytesRead = result.bytesRead;
    } catch (error) {
      throw mapFsError(error, displayPath);
    }
    if (bytesRead === 0) break;
    // 逐块检查 NUL 而不是只嗅探开头 8 KiB，与 edit_file 的全文 NUL 检查口径一致。
    if (buffer.subarray(0, bytesRead).includes(0)) {
      throw new HarnessError(`Cannot read binary file (contains NUL bytes): ${displayPath}`, {
        code: errorCodes.binary,
      });
    }
    position += bytesRead;

    pending += decodeUtf8(decoder, buffer.subarray(0, bytesRead), true, displayPath, errorCodes);
    let lineStart = 0;
    let newlineIndex = pending.indexOf('\n', lineStart);
    while (newlineIndex !== -1) {
      consumeReadLine(state, pending.slice(lineStart, newlineIndex), true);
      if (state.stopped) break;
      lineStart = newlineIndex + 1;
      newlineIndex = pending.indexOf('\n', lineStart);
    }
    if (state.stopped) break;
    pending = keepPendingLeftover(state, pending.slice(lineStart));
  }

  if (!state.stopped) {
    pending += decodeUtf8(decoder, undefined, false, displayPath, errorCodes);
    if (pending !== '') {
      consumeReadLine(state, pending, false);
    } else if (state.discardedUnterminated) {
      // 最后一行无尾换行且因位于 offset 之前被丢弃，EOF 时补计一次。
      state.totalLines += 1;
      state.discardedUnterminated = false;
    }
  }

  if (state.totalLines < state.offset) {
    if (state.totalLines === 0 && state.offset === 1) {
      return '';
    }
    throw new HarnessError(
      `Offset ${state.offset} is out of range: ${displayPath} has ${state.totalLines} line(s)`,
      { code: errorCodes.offsetOutOfRange },
    );
  }
  return finalizeReadOutput(state);
}

function decodeUtf8(
  decoder: TextDecoder,
  chunk: Uint8Array | undefined,
  stream: boolean,
  relative: string,
  errorCodes: TextReadErrorCodes,
): string {
  try {
    return decoder.decode(chunk, { stream });
  } catch (cause) {
    throw new HarnessError(`File is not valid UTF-8 text: ${relative}`, {
      code: errorCodes.binary,
      cause,
    });
  }
}

/**
 * 处理块末尾尚未遇到换行的剩余片段：
 * offset 之前的行只用于计数，超长行提前截断，避免把整行读入内存。
 */
function keepPendingLeftover(state: ReadState, leftover: string): string {
  if (leftover === '') return '';
  const lineNo = state.totalLines + 1;
  if (lineNo < state.offset) {
    state.discardedUnterminated = true;
    return '';
  }
  if (leftover.length > state.maxReadBytes) {
    consumeReadLine(state, leftover.slice(0, state.maxReadBytes), false);
    return '';
  }
  return leftover;
}

function consumeReadLine(state: ReadState, rawLine: string, terminatedByNewline: boolean): void {
  state.totalLines += 1;
  state.discardedUnterminated = false;
  const lineNo = state.totalLines;
  if (lineNo < state.offset) return;
  if (state.emittedCount >= state.limit) {
    state.truncation = 'lines';
    state.nextOffset = lineNo;
    state.stopped = true;
    return;
  }
  // 行尾的 \r 来自 CRLF，展示时去掉，避免污染输出。
  const content = terminatedByNewline && rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const formatted = `${String(lineNo).padStart(6)}\t${content}\n`;
  const formattedBytes = Buffer.byteLength(formatted, 'utf8');
  if (state.outputBytes + formattedBytes > state.maxReadBytes) {
    appendTruncatedLine(state, lineNo, formatted);
    return;
  }
  state.output += formatted;
  state.outputBytes += formattedBytes;
  if (state.emittedCount === 0) state.firstEmittedLine = lineNo;
  state.lastEmittedLine = lineNo;
  state.emittedCount += 1;
}

function appendTruncatedLine(state: ReadState, lineNo: number, formatted: string): void {
  if (state.emittedCount === 0) {
    // 首行就超出预算时输出截断后的前缀，并用 next offset 跳过该行，
    // 否则模型按同一 offset 重试仍拿不到内容。
    state.truncation = 'line-truncated';
    state.output += decodeUtf8Prefix(Buffer.from(formatted, 'utf8'), state.maxReadBytes);
    state.firstEmittedLine = lineNo;
    state.lastEmittedLine = lineNo;
    state.emittedCount = 1;
    state.nextOffset = lineNo + 1;
  } else {
    state.truncation = 'bytes';
    state.nextOffset = lineNo;
  }
  state.stopped = true;
}

function finalizeReadOutput(state: ReadState): string {
  if (state.truncation === 'none') return state.output;
  let marker: string;
  if (state.truncation === 'lines') {
    marker = `[truncated: showing lines ${state.firstEmittedLine}-${state.lastEmittedLine}; next offset=${state.nextOffset}]`;
  } else if (state.truncation === 'line-truncated') {
    // 行式 offset 无法定位到行内位置，明确告知剩余部分不可续读，避免模型反复重试。
    marker = `[truncated: line ${state.firstEmittedLine} exceeds output limit; remainder of this line omitted and cannot be read via offset; next offset=${state.nextOffset} if the file has more lines]`;
  } else {
    marker = `[truncated: output limit reached; next offset=${state.nextOffset}]`;
  }
  const separator = state.output === '' || state.output.endsWith('\n') ? '' : '\n';
  return `${state.output}${separator}${marker}`;
}

/** 在字节预算内解码前缀，回退到多字节字符边界，避免产生替换字符。 */
export function decodeUtf8Prefix(buffer: Buffer, maxBytes: number): string {
  const limit = Math.min(maxBytes, buffer.length);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let length = limit; length >= Math.max(0, limit - 3); length -= 1) {
    try {
      return decoder.decode(buffer.subarray(0, length));
    } catch {
      // 末尾可能是被截断的多字节字符，少取一个字节再试。
    }
  }
  return '';
}
