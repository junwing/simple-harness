import { lstat, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { HarnessError } from '../../errors.ts';

/** 已通过 realpath 校验的工作区上下文。 */
export interface WorkspaceContext {
  readonly root: string;
}

export interface ResolveWorkspacePathOptions {
  /** 目标可以不存在（用于写入新文件）；默认 false。 */
  allowMissing?: boolean;
}

export interface ResolvedWorkspacePath {
  /** 真实目标路径；目标不存在时为基于最近存在祖先拼出的规范路径。 */
  absolute: string;
  /** 相对工作区根目录的 POSIX 风格路径；根目录自身为 ''。 */
  relative: string;
  /** 用户传入路径解析后的绝对路径（未展开最终符号链接），用于识别最终目标是否为符号链接。 */
  requested: string;
  exists: boolean;
  isSymbolicLink: boolean;
}

/** 校验并解析工作区根目录；失败时抛 TOOL_WORKSPACE_INVALID。 */
export async function createWorkspaceContext(root: string): Promise<WorkspaceContext> {
  if (typeof root !== 'string' || root.trim() === '' || root.includes('\0')) {
    throw new HarnessError('Workspace root must be a non-empty path', {
      code: 'TOOL_WORKSPACE_INVALID',
    });
  }
  const resolved = path.resolve(root);
  let real: string;
  try {
    real = await realpath(resolved);
  } catch (cause) {
    throw new HarnessError(`Workspace root does not exist or cannot be resolved: ${resolved}`, {
      code: 'TOOL_WORKSPACE_INVALID',
      cause,
    });
  }
  let info: Stats;
  try {
    info = await stat(real);
  } catch (cause) {
    throw new HarnessError(`Workspace root cannot be inspected: ${resolved}`, {
      code: 'TOOL_WORKSPACE_INVALID',
      cause,
    });
  }
  if (!info.isDirectory()) {
    throw new HarnessError(`Workspace root is not a directory: ${resolved}`, {
      code: 'TOOL_WORKSPACE_INVALID',
    });
  }
  return { root: real };
}

/**
 * 将模型传入路径解析到工作区内，并通过真实路径比较阻止 `..` 与符号链接逃逸。
 * 目标不存在时仅在 allowMissing 为 true 时返回基于真实祖先拼出的规范路径。
 */
export async function resolveWorkspacePath(
  workspace: WorkspaceContext,
  inputPath: string,
  options: ResolveWorkspacePathOptions = {},
): Promise<ResolvedWorkspacePath> {
  if (
    typeof inputPath !== 'string' ||
    inputPath.trim() === '' ||
    inputPath.includes('\0')
  ) {
    throw new HarnessError('Path must be a non-empty string without NUL characters', {
      code: 'TOOL_PATH_INVALID',
    });
  }

  const root = workspace.root;
  // path.resolve 对绝对路径会忽略 root，对相对路径按 root 解析。
  const requested = path.resolve(root, inputPath);
  let targetInfo: Stats | undefined;
  try {
    targetInfo = await lstat(requested);
  } catch (error) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      throw mapFsError(error, inputPath);
    }
  }

  if (targetInfo !== undefined) {
    let realTarget: string;
    try {
      realTarget = await realpath(requested);
    } catch (error) {
      if (targetInfo.isSymbolicLink() && isErrno(error, 'ENOENT')) {
        throw new HarnessError(`Symbolic link target does not exist: ${inputPath}`, {
          code: 'TOOL_NOT_FOUND',
          cause: error,
        });
      }
      throw mapFsError(error, inputPath);
    }
    assertPathInside(root, realTarget, inputPath);
    return {
      absolute: realTarget,
      relative: toRelativePath(root, realTarget),
      requested,
      exists: true,
      isSymbolicLink: targetInfo.isSymbolicLink(),
    };
  }

  if (options.allowMissing !== true) {
    throw new HarnessError(`File or directory does not exist: ${inputPath}`, {
      code: 'TOOL_NOT_FOUND',
    });
  }

  // 目标不存在：对最近存在的祖先目录做 realpath，再拼接剩余路径段，
  // 从而识别「父目录是符号链接且指向工作区外」的逃逸。
  const segments: string[] = [path.basename(requested)];
  let ancestor = path.dirname(requested);
  let realAncestor: string | undefined;
  while (realAncestor === undefined) {
    try {
      realAncestor = await realpath(ancestor);
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw mapFsError(error, inputPath);
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new HarnessError(`Path cannot be resolved inside the workspace: ${inputPath}`, {
          code: 'TOOL_PATH_OUTSIDE_WORKSPACE',
          cause: error,
        });
      }
      segments.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }

  const candidate = path.resolve(realAncestor, ...segments);
  assertPathInside(root, candidate, inputPath);
  return {
    absolute: candidate,
    relative: toRelativePath(root, candidate),
    requested,
    exists: false,
    isSymbolicLink: false,
  };
}

/** 断言解析后的路径不是工作区根目录自身。 */
export function assertNotWorkspaceRoot(
  workspace: WorkspaceContext,
  resolved: ResolvedWorkspacePath,
  action: string,
): void {
  if (resolved.relative === '') {
    throw new HarnessError(`Cannot ${action} the workspace root`, {
      code: 'TOOL_PATH_INVALID',
    });
  }
}

/** 把实际路径转为相对工作区的 POSIX 风格路径，用于工具输出。 */
export function toRelativePath(root: string, absolute: string): string {
  const relative = path.relative(root, absolute);
  return relative.split(path.sep).join('/');
}

/** 将文件系统错误映射为对模型可读的 HarnessError。 */
export function mapFsError(error: unknown, target: string): HarnessError {
  if (error instanceof HarnessError) {
    return error;
  }
  if (isErrno(error, 'ENOENT')) {
    return new HarnessError(`File or directory does not exist: ${target}`, {
      code: 'TOOL_NOT_FOUND',
      cause: error,
    });
  }
  if (isErrno(error, 'EISDIR')) {
    return new HarnessError(`Path is a directory, not a file: ${target}`, {
      code: 'TOOL_NOT_FILE',
      cause: error,
    });
  }
  if (isErrno(error, 'ENOTDIR')) {
    return new HarnessError(`Path component is not a directory: ${target}`, {
      code: 'TOOL_NOT_FILE',
      cause: error,
    });
  }
  if (isErrno(error, 'EEXIST')) {
    return new HarnessError(`Target already exists: ${target}`, {
      code: 'TOOL_ALREADY_EXISTS',
      cause: error,
    });
  }
  if (isErrno(error, 'ELOOP')) {
    return new HarnessError(`Too many symbolic links: ${target}`, {
      code: 'TOOL_PATH_INVALID',
      cause: error,
    });
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new HarnessError(`File operation failed for ${target}: ${detail}`, {
    code: 'TOOL_OPERATION_FAILED',
    cause: error,
  });
}

/** 判断错误是否为指定 errno 的 Node 系统错误。 */
export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

/** 判断 candidate 是否位于 root 内（含 root 自身）；路径围栏判定统一引用这一份实现。 */
export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function assertPathInside(root: string, candidate: string, inputPath: string): void {
  if (!isPathInside(root, candidate)) {
    throw new HarnessError(`Path is outside the workspace root: ${inputPath}`, {
      code: 'TOOL_PATH_OUTSIDE_WORKSPACE',
    });
  }
}
