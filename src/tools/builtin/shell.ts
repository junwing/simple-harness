import { stat } from 'node:fs/promises';
import { HarnessError } from '../../errors.ts';
import type { ToolContext, ToolDefinition } from '../../types.ts';
import {
  buildProcessEnv,
  describeStatus,
  resolveProcessTimeout,
  resolveShellCommand,
  runProcess,
} from './process.ts';
import { mapFsError, resolveWorkspacePath } from './workspace.ts';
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

  const timeoutMs = resolveProcessTimeout(options.timeoutMs, request.timeoutMs);
  const env = buildProcessEnv(options);
  const shell = resolveShellCommand(env, request.command);
  const result = await runProcess({
    file: shell.file,
    args: shell.args,
    cwd,
    env,
    timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    ...(signal !== undefined ? { signal } : {}),
  });

  if (result.kind === 'abort') {
    throw result.abortReason ?? new DOMException('The operation was aborted', 'AbortError');
  }
  if (result.kind === 'timeout') {
    throw new HarnessError(`Shell command timed out after ${timeoutMs} ms\n${result.output}`, {
      code: 'TOOL_SHELL_TIMEOUT',
    });
  }
  if (result.kind === 'spawn_error') {
    const failure = result.spawnError ?? new Error('unknown spawn error');
    const suffix = result.output === '' ? '' : `\n${result.output}`;
    throw new HarnessError(`Failed to start shell command: ${failure.message}${suffix}`, {
      code: 'TOOL_SHELL_FAILED',
      cause: failure,
    });
  }
  if (result.exitCode !== 0) {
    throw new HarnessError(
      `Shell command failed (${describeStatus(result.exitCode, result.terminationSignal)})\n${result.output}`,
      { code: 'TOOL_SHELL_FAILED' },
    );
  }
  return result.output;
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
