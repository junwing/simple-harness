import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { sliceUtf8Prefix } from './utf8.ts';

export interface OffloadOptions {
  dir: string;
  thresholdBytes: number;
  previewBytes: number;
  projectRoot: string;
  /** 可选告警出口；未提供时模块内部使用 `(m) => console.warn(\`[result-store] ${m}\`)`（非静默） */
  warn?: (message: string) => void;
}

export interface OffloadResult {
  content: string;
  offloaded: boolean;
  filePath?: string;
  bytes?: number;
}

/** 进程内损坏残留文件缓存：同一路径只校验/告警一次，后续静默降级。 */
const damagedPaths = new Set<string>();

/** 仅测试用：清空损坏残留缓存；生产代码禁止调用。 */
export function resetDamagedPathsForTest(): void {
  damagedPaths.clear();
}

/** 外置目录安全判定失败（内部使用，由 offloadToolResult 捕获降级）。 */
class OffloadGuardError extends Error {}

/**
 * 大工具结果外置：超过阈值时按内容哈希写入 `<dir>/<sha256>.txt`，返回带预览的占位文本。
 * 任何文件系统错误或路径围栏失败都降级为原样返回，不向上抛错。
 */
export function offloadToolResult(content: string, options: OffloadOptions): OffloadResult {
  const warn = options.warn ?? ((message: string) => { console.warn(`[result-store] ${message}`); });
  const bytes = Buffer.byteLength(content, 'utf8');
  if (options.thresholdBytes <= 0 || bytes <= options.thresholdBytes) {
    return { content, offloaded: false };
  }

  const buffer = Buffer.from(content, 'utf8');
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const dir = path.isAbsolute(options.dir)
    ? path.resolve(options.dir)
    : path.resolve(options.projectRoot, options.dir);
  const filePath = path.join(dir, `${sha256}.txt`);

  if (damagedPaths.has(filePath)) {
    return { content, offloaded: false };
  }

  try {
    const safeDir = ensureSafeDir(options.projectRoot, dir);
    const targetPath = path.join(safeDir, `${sha256}.txt`);
    if (damagedPaths.has(targetPath)) {
      return { content, offloaded: false };
    }

    const reuseExisting = tryReuseExisting(targetPath, buffer, bytes, sha256, warn);
    if (reuseExisting === 'damaged' || reuseExisting === 'cached') {
      return { content, offloaded: false };
    }
    if (reuseExisting === 'missing') {
      try {
        writeNewFile(targetPath, buffer);
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) {
          throw error;
        }
        // 并发或已存在同名文件：回到复用校验分支。
        const retried = tryReuseExisting(targetPath, buffer, bytes, sha256, warn);
        if (retried === 'damaged' || retried === 'cached') {
          return { content, offloaded: false };
        }
        if (retried !== 'reused') {
          throw error;
        }
      }
    }

    const preview = buildPreview(content, options.previewBytes);
    return {
      content: buildStub(targetPath, bytes, preview.preview, preview.previewBytesActual),
      offloaded: true,
      filePath: targetPath,
      bytes,
    };
  } catch (error) {
    if (damagedPaths.has(filePath)) {
      return { content, offloaded: false };
    }
    const message = error instanceof Error ? error.message : String(error);
    warn(`工具结果外置失败，已回退为原样返回：${message}`);
    return { content, offloaded: false };
  }
}

/**
 * 独立 realpath 围栏：dir 必须是 projectRoot 的严格子目录，路径段中不得出现符号链接，
 * 不存在时创建后再次按 realpath 复核，返回可安全写入的目录真实路径。
 */
function ensureSafeDir(projectRoot: string, dir: string): string {
  const rootResolved = path.resolve(projectRoot);
  const lexicalRelative = path.relative(rootResolved, path.resolve(dir));
  if (
    lexicalRelative === '' ||
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRelative)
  ) {
    throw new OffloadGuardError('外置目录必须是项目根目录内的子目录');
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(rootResolved);
  } catch (error) {
    throw new OffloadGuardError(
      `无法解析项目根目录：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let prefix = realRoot;
  const segments = lexicalRelative.split(path.sep).filter((segment) => segment !== '');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    const candidate = path.join(prefix, segment);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        // 尚未创建的尾段统一创建后按 realpath 复核，确保期间未被替换为符号链接。
        mkdirSync(path.join(prefix, ...segments.slice(index)), { recursive: true, mode: 0o700 });
        break;
      }
      throw new OffloadGuardError(
        `无法检查外置目录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (stats.isSymbolicLink()) {
      throw new OffloadGuardError('外置目录路径包含符号链接');
    }
    if (!stats.isDirectory()) {
      throw new OffloadGuardError('外置目录路径包含非目录项');
    }
    try {
      prefix = realpathSync(candidate);
    } catch (error) {
      throw new OffloadGuardError(
        `无法解析外置目录：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isInside(realRoot, prefix)) {
      throw new OffloadGuardError('外置目录解析后逃逸出项目根目录');
    }
  }

  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch (error) {
    throw new OffloadGuardError(
      `无法解析外置目录：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isInside(realRoot, realDir)) {
    throw new OffloadGuardError('外置目录解析后逃逸出项目根目录');
  }
  return realDir;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function tryReuseExisting(
  filePath: string,
  buffer: Buffer,
  bytes: number,
  sha256: string,
  warn: (message: string) => void,
): 'missing' | 'reused' | 'damaged' | 'cached' {
  if (damagedPaths.has(filePath)) {
    return 'cached';
  }
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return 'missing';
    }
    throw error;
  }
  let valid = false;
  if (stats.isFile() && !stats.isSymbolicLink() && stats.size === bytes) {
    try {
      const existing = readFileSync(filePath);
      valid =
        existing.length === bytes &&
        createHash('sha256').update(existing).digest('hex') === sha256;
    } catch {
      valid = false;
    }
  }
  if (valid) {
    return 'reused';
  }
  damagedPaths.add(filePath);
  warn(
    `工具结果外置失败，已回退为原样返回：已存在残留文件校验失败（大小或哈希不匹配），请手工清理 ${filePath} 后重启进程以重新校验`,
  );
  return 'damaged';
}

function writeNewFile(filePath: string, buffer: Buffer): void {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, 0o600);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new OffloadGuardError('外置文件不是普通文件');
    }
    writeSync(fd, buffer, 0, buffer.length, 0);
    if (!fstatSync(fd).isFile()) {
      throw new OffloadGuardError('外置文件写入后不是普通文件');
    }
    fsyncSync(fd);
  } catch (error) {
    // 仅清理本次独占创建且写入失败的文件，避免残留半截文件污染后续调用。
    try {
      unlinkSync(filePath);
    } catch {
      // 忽略清理失败
    }
    throw error;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 忽略关闭失败
    }
  }
}

function buildPreview(
  content: string,
  previewBytes: number,
): { preview: string; previewBytesActual: number } {
  const full = Buffer.from(content, 'utf8');
  let previewBuf = sliceUtf8Prefix(full, previewBytes);
  const lastNewline = previewBuf.lastIndexOf(0x0a);
  if (lastNewline >= 0 && lastNewline >= previewBuf.length / 2) {
    previewBuf = previewBuf.subarray(0, lastNewline);
  }
  return { preview: previewBuf.toString('utf8'), previewBytesActual: previewBuf.length };
}

function buildStub(
  filePath: string,
  bytes: number,
  preview: string,
  previewBytesActual: number,
): string {
  const omitted = bytes - previewBytesActual;
  const lines = [
    `[tool result stored: ${bytes} bytes]`,
    `file: ${filePath}`,
    `preview (first ${previewBytesActual} bytes):`,
  ];
  let body = lines.join('\n');
  body += '\n' + preview;
  if (!preview.endsWith('\n')) body += '\n';
  body += `[omitted ${omitted} bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]`;
  return body;
}
