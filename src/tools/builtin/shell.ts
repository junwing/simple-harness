import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { HarnessError } from '../../errors.ts';
import type { ToolContext, ToolDefinition } from '../../types.ts';
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_SHELL_TIMEOUT_MS } from './types.ts';
import { isErrno, mapFsError, resolveWorkspacePath } from './workspace.ts';
import type { WorkspaceContext } from './workspace.ts';

export interface ShellToolOptions {
  /** 配置的默认与最大超时（毫秒）。 */
  timeoutMs: number;
  /** stdout + stderr 合计捕获字节上限。 */
  maxOutputBytes: number;
  /** 是否继承完整环境变量；默认 false 仅透传白名单。 */
  inheritEnv: boolean;
  /** 测试注入的环境变量来源，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

interface RunShellInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

/** SIGTERM 之后等待进程组自行退出的宽限时间。 */
const KILL_GRACE_MS = 2000;
/** 主进程退出后等待 stdio 排空的宽限时间；超时后主动销毁管道结算。 */
const STREAM_DRAIN_GRACE_MS = 200;
/** SIGKILL 之后的最终兜底宽限，防止后代进程持有管道导致 Promise 永不结算。 */
const FORCED_SETTLE_GRACE_MS = 500;

const POSIX_SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
] as const;

const WINDOWS_SAFE_ENV_KEYS = [
  'SystemRoot',
  'PATHEXT',
  'COMSPEC',
  'ComSpec',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
] as const;

/** 创建 run_shell 工具；工作区上下文用于解析并限制 cwd。 */
export function createShellTool(
  workspace: WorkspaceContext,
  options: ShellToolOptions,
): ToolDefinition {
  return {
    name: 'run_shell',
    description:
      'Run a shell command with the workspace as default working directory and return exit code, stdout, and stderr. Stdin is closed; only minimal environment variables are passed unless configured otherwise. Same-process-group background processes may be awaited; running processes or discarded detached output are reported as an output note. Non-zero exits, timeouts, and cancellation return errors.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, maxLength: 8192 },
        cwd: { type: 'string', minLength: 1 },
        timeoutMs: { type: 'integer', minimum: 1 },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async execute(input: unknown, context: ToolContext): Promise<string> {
      const request = input as RunShellInput;
      const signal = context.signal;
      signal?.throwIfAborted();
      return await executeShell(workspace, options, request, signal);
    },
  };
}

async function executeShell(
  workspace: WorkspaceContext,
  options: ShellToolOptions,
  request: RunShellInput,
  signal: AbortSignal | undefined,
): Promise<string> {
  const cwd = await resolveCwd(workspace, request.cwd);
  signal?.throwIfAborted();

  const timeoutMs = resolveTimeout(options.timeoutMs, request.timeoutMs);
  const env = buildShellEnv(options);
  const shell = resolveShell(env, request.command);
  const maxOutputBytes = normalizePositiveInteger(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  // 两个流平分总预算，避免单个流耗尽全部额度导致另一个流完全丢失。
  const perStreamBudget = Math.floor(maxOutputBytes / 2);
  const stdoutCapture = new OutputCapture(perStreamBudget);
  const stderrCapture = new OutputCapture(perStreamBudget);
  const isWindows = process.platform === 'win32';

  return await new Promise<string>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(shell.file, shell.args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(isWindows ? {} : { detached: true }),
      });
    } catch (cause) {
      reject(
        new HarnessError(`Failed to start shell command: ${describeError(cause)}`, {
          code: 'TOOL_SHELL_FAILED',
          cause,
        }),
      );
      return;
    }

    let settled = false;
    let terminationCause: 'timeout' | 'abort' | undefined;
    let abortReason: unknown;
    let spawnError: Error | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;
    let exitedCode: number | null | undefined;
    let exitedSignal: NodeJS.Signals | null | undefined;
    let drainNote: string | undefined;

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      if (forceSettleTimer !== undefined) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const settle = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      action();
    };

    const settleWithStatus = (
      code: number | null,
      terminationSignal: NodeJS.Signals | null,
    ): void => {
      const stdout = stdoutCapture.render('stdout');
      const stderr = stderrCapture.render('stderr');
      if (
        terminationCause === undefined &&
        drainNote === undefined &&
        hasLiveProcessGroupMembers(child.pid)
      ) {
        // 同组后台进程已关闭/重定向 stdio 导致 close 提前触发：按主进程退出码返回，
        // 但显式提示仍有残留进程，避免模型误以为命令已完全结束。
        drainNote =
          'note: process group still has running process(es); they were not waited for or terminated';
      }
      const baseOutput = formatOutput(code, terminationSignal, stdout, stderr);
      const output = drainNote === undefined ? baseOutput : `${baseOutput}\n${drainNote}`;

      if (terminationCause === 'abort') {
        settle(() => {
          reject(abortReason ?? new DOMException('The operation was aborted', 'AbortError'));
        });
        return;
      }
      if (terminationCause === 'timeout') {
        settle(() => {
          reject(
            new HarnessError(`Shell command timed out after ${timeoutMs} ms\n${output}`, {
              code: 'TOOL_SHELL_TIMEOUT',
            }),
          );
        });
        return;
      }
      if (spawnError !== undefined) {
        const failure = spawnError;
        settle(() => {
          reject(
            new HarnessError(`Failed to start shell command: ${failure.message}\n${output}`, {
              code: 'TOOL_SHELL_FAILED',
              cause: failure,
            }),
          );
        });
        return;
      }
      if (code === 0) {
        settle(() => resolve(output));
        return;
      }
      settle(() => {
        reject(
          new HarnessError(
            `Shell command failed (${describeStatus(code, terminationSignal)})\n${output}`,
            { code: 'TOOL_SHELL_FAILED' },
          ),
        );
      });
    };

    const terminate = (): void => {
      const pid = child.pid;
      if (pid === undefined) {
        return;
      }
      if (isWindows) {
        terminateWindowsTree(pid, child);
        return;
      }
      signalPosixGroup(pid, 'SIGTERM', child);
      if (killTimer !== undefined) {
        return;
      }
      // SIGTERM 后宽限 2 秒再强制结束，避免忽略终止信号的子进程残留。
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (!settled) {
          signalPosixGroup(pid, 'SIGKILL', child);
        }
      }, KILL_GRACE_MS);
    };

    const scheduleForceSettle = (): void => {
      if (settled || forceSettleTimer !== undefined) {
        return;
      }
      // 纯防御分支：现有场景均由 SIGTERM → exit → 排空/close 结算覆盖；
      // 这里兜底进程无法退出或平台无法确认退出的极端情况，避免 Promise 永久挂起。
      forceSettleTimer = setTimeout(() => {
        forceSettleTimer = undefined;
        if (settled) {
          return;
        }
        const pid = child.pid;
        if (pid !== undefined) {
          if (isWindows) {
            child.kill('SIGKILL');
          } else {
            signalPosixGroup(pid, 'SIGKILL', child);
          }
        }
        drainNote ??=
          'note: output pipes remained open after process exit; remaining output was discarded';
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleWithStatus(exitedCode ?? null, exitedSignal ?? null);
      }, KILL_GRACE_MS + FORCED_SETTLE_GRACE_MS);
    };

    const requestTermination = (cause: 'timeout' | 'abort'): void => {
      if (settled || terminationCause !== undefined) {
        return;
      }
      terminationCause = cause;
      terminate();
      scheduleForceSettle();
    };

    const onAbort = (): void => {
      abortReason = signal?.reason;
      requestTermination('abort');
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutCapture.append(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrCapture.append(chunk);
    });

    child.on('error', (cause) => {
      spawnError = cause;
      // 进程未成功启动时不会再有 close 事件，立即以启动失败结算。
      if (child.pid === undefined) {
        settle(() => {
          reject(
            new HarnessError(`Failed to start shell command: ${cause.message}`, {
              code: 'TOOL_SHELL_FAILED',
              cause,
            }),
          );
        });
      }
    });

    child.on('exit', (code, terminationSignal) => {
      exitedCode = code;
      exitedSignal = terminationSignal;
      if (settled || drainTimer !== undefined) {
        return;
      }
      // 同组后台进程仍在运行时保留超时计时器并继续等待 close，避免固定排空窗口
      // 截断其输出或留下孤儿；后台进程结束后自然收齐输出，过长则由超时终止整个进程组。
      if (hasLiveProcessGroupMembers(child.pid)) {
        return;
      }
      // 主进程已退出且进程组无存活成员（管道可能被逃逸后代持有），
      // 超时不再触发；给 stdio 一个短暂排空窗口后结算。
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        if (settled) {
          return;
        }
        drainNote =
          'note: output pipes remained open after process exit; remaining output was discarded';
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleWithStatus(code, terminationSignal);
      }, STREAM_DRAIN_GRACE_MS);
    });

    child.on('close', (code, terminationSignal) => {
      settleWithStatus(code, terminationSignal);
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      requestTermination('timeout');
    }, timeoutMs);
  });
}

async function resolveCwd(
  workspace: WorkspaceContext,
  inputCwd: string | undefined,
): Promise<string> {
  if (inputCwd === undefined) {
    return workspace.root;
  }
  const resolved = await resolveWorkspacePath(workspace, inputCwd, { allowMissing: false });
  let info;
  try {
    info = await stat(resolved.absolute);
  } catch (error) {
    throw mapFsError(error, inputCwd);
  }
  if (!info.isDirectory()) {
    throw new HarnessError(`Working directory is not a directory: ${inputCwd}`, {
      code: 'TOOL_NOT_DIRECTORY',
    });
  }
  return resolved.absolute;
}

/** 判断 POSIX 进程组内是否仍有存活成员；Windows 无对应进程组语义，沿用排空策略。 */
function hasLiveProcessGroupMembers(pid: number | undefined): boolean {
  if (pid === undefined || process.platform === 'win32') {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, 'ESRCH');
  }
}

function resolveTimeout(limitMs: number, requestedMs: number | undefined): number {
  const limit = normalizePositiveInteger(limitMs, DEFAULT_SHELL_TIMEOUT_MS);
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) {
    return limit;
  }
  // 模型传入的 timeoutMs 只能收紧上限，不能突破配置值。
  const requested = Math.max(1, Math.floor(requestedMs));
  return Math.min(requested, limit);
}

function normalizePositiveInteger(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function buildShellEnv(options: ShellToolOptions): NodeJS.ProcessEnv {
  const source = options.env ?? process.env;
  if (options.inheritEnv) {
    return { ...source };
  }
  const env: NodeJS.ProcessEnv = {};
  const keys =
    process.platform === 'win32'
      ? [...POSIX_SAFE_ENV_KEYS, ...WINDOWS_SAFE_ENV_KEYS]
      : POSIX_SAFE_ENV_KEYS;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('LC_') && value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

/** 模型生成的命令按 POSIX 语法书写，仅采用已知兼容的登录 shell，其余回退 /bin/sh。 */
const POSIX_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);

function resolveShell(
  env: NodeJS.ProcessEnv,
  command: string,
): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', command] };
  }
  const configured = env.SHELL;
  const file =
    configured !== undefined && POSIX_SHELL_NAMES.has(path.basename(configured).toLowerCase())
      ? configured
      : '/bin/sh';
  return { file, args: ['-c', command] };
}

/** 按流分别保留头部与尾部，保证截断后总保留字节不超过分配预算。 */
class OutputCapture {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly headChunks: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer = Buffer.alloc(0);
  private totalBytes = 0;

  constructor(budgetBytes: number) {
    // 头尾各占一半，截断时同时保留开头上下文与结尾结果。
    this.headLimit = Math.floor(budgetBytes / 2);
    this.tailLimit = budgetBytes - this.headLimit;
  }

  append(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    this.appendHead(chunk);
    this.appendTail(chunk);
  }

  render(label: 'stdout' | 'stderr'): string {
    const tail = this.selectTail(this.headBytes);
    const retained = this.headBytes + tail.length;
    const head =
      this.headChunks.length === 0
        ? Buffer.alloc(0)
        : Buffer.concat(this.headChunks, this.headBytes);
    if (this.totalBytes <= retained) {
      return Buffer.concat([head, tail]).toString('utf8');
    }
    // 字节预算切点可能落在多字节 UTF-8 序列中间，向字符边界对齐后再解码，避免产生 U+FFFD。
    const safeHead = trimIncompleteUtf8Tail(head);
    const safeTail = trimIncompleteUtf8Head(tail);
    const omitted = this.totalBytes - safeHead.length - safeTail.length;
    const parts: string[] = [];
    if (safeHead.length > 0) {
      parts.push(safeHead.toString('utf8'));
    }
    parts.push(`[${label} truncated: omitted ${omitted} bytes]`);
    if (safeTail.length > 0) {
      parts.push(safeTail.toString('utf8'));
    }
    return parts.join('\n');
  }

  private appendHead(chunk: Buffer): void {
    if (this.headBytes >= this.headLimit) {
      return;
    }
    const take = Math.min(this.headLimit - this.headBytes, chunk.length);
    if (take <= 0) {
      return;
    }
    // 复制切片，避免为小段头部保留整个大 chunk 的内存。
    const slice = Buffer.from(chunk.subarray(0, take));
    this.headChunks.push(slice);
    this.headBytes += take;
  }

  private appendTail(chunk: Buffer): void {
    if (this.tailLimit === 0) {
      return;
    }
    if (chunk.length >= this.tailLimit) {
      this.tail = Buffer.from(chunk.subarray(chunk.length - this.tailLimit));
      return;
    }
    const combined = Buffer.concat([this.tail, chunk]);
    this.tail =
      combined.length > this.tailLimit
        ? Buffer.from(combined.subarray(combined.length - this.tailLimit))
        : combined;
  }

  /** tail 覆盖流末尾若干字节；去掉与 head 重叠的部分，避免小输出重复拼接。 */
  private selectTail(headLength: number): Buffer {
    const tailStart = this.totalBytes - this.tail.length;
    const skip = headLength > tailStart ? headLength - tailStart : 0;
    if (skip >= this.tail.length) {
      return Buffer.alloc(0);
    }
    return this.tail.subarray(skip);
  }
}

/** 返回 UTF-8 首字节对应的字符字节长度；非法首字节返回 0。 */
function utf8SequenceLength(leadByte: number): number {
  if (leadByte < 0x80) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 0;
}

/** 去掉头部缓冲区末尾被切开的 UTF-8 多字节序列。 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer;
  let leadIndex = buffer.length - 1;
  while (
    leadIndex >= 0 &&
    buffer.length - leadIndex <= 4 &&
    ((buffer[leadIndex] ?? 0) & 0xc0) === 0x80
  ) {
    leadIndex -= 1;
  }
  if (leadIndex < 0) return buffer;
  const expected = utf8SequenceLength(buffer[leadIndex] ?? 0);
  if (expected === 0) return buffer;
  return buffer.length - leadIndex < expected ? buffer.subarray(0, leadIndex) : buffer;
}

/** 去掉尾部缓冲区开头被切开的 UTF-8 续字节。 */
function trimIncompleteUtf8Head(buffer: Buffer): Buffer {
  let start = 0;
  while (start < buffer.length && start < 3 && ((buffer[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return start === 0 ? buffer : buffer.subarray(start);
}

function formatOutput(
  exitCode: number | null,
  terminationSignal: NodeJS.Signals | null,
  stdout: string,
  stderr: string,
): string {
  const status =
    exitCode !== null
      ? `exit_code: ${exitCode}`
      : `signal: ${terminationSignal ?? 'unknown'}`;
  return [
    status,
    'stdout:',
    stdout === '' ? '(empty)' : stdout,
    'stderr:',
    stderr === '' ? '(empty)' : stderr,
  ].join('\n');
}

function describeStatus(
  code: number | null,
  terminationSignal: NodeJS.Signals | null,
): string {
  if (code !== null) {
    return `exit code ${code}`;
  }
  if (terminationSignal !== null) {
    return `signal ${terminationSignal}`;
  }
  return 'unknown status';
}

function signalPosixGroup(
  pid: number,
  signal: NodeJS.Signals,
  child: ChildProcess,
): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (isErrno(error, 'ESRCH')) {
      return;
    }
    // 进程组终止失败时退回终止直接子进程，尽量避免留下孤儿进程。
    try {
      child.kill(signal);
    } catch {
      // 子进程可能已退出，忽略终止失败。
    }
  }
}

function terminateWindowsTree(pid: number, child: ChildProcess): void {
  let killer: ChildProcess;
  try {
    killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    child.kill();
    return;
  }
  killer.on('error', () => {
    child.kill();
  });
  killer.on('exit', (code) => {
    if (code !== 0) {
      child.kill();
    }
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
