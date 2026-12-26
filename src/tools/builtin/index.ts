import type { ToolDefinition } from '../../types.ts';
import { createFileTools } from './fs-tools.ts';
import { createShellTool } from './shell.ts';
import { createWorkspaceContext } from './workspace.ts';
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_READ_LIMIT,
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_OUTPUT_BYTES_LIMIT,
  MAX_READ_BYTES_LIMIT,
  MAX_READ_LIMIT,
  MAX_SHELL_TIMEOUT_MS,
} from './types.ts';
import type { BuiltinToolsOptions } from './types.ts';

export { BUILTIN_TOOL_NAMES } from './types.ts';
export type { BuiltinShellOptions, BuiltinToolName, BuiltinToolsOptions } from './types.ts';

/**
 * 创建默认内置工具集：四个文件工具默认启用，run_shell 需显式开启。
 * 工作区根目录必须存在且为目录，失败抛 TOOL_WORKSPACE_INVALID。
 */
export async function createBuiltinTools(
  options: BuiltinToolsOptions,
): Promise<ToolDefinition[]> {
  const workspace = await createWorkspaceContext(options.workspaceRoot);
  const tools: ToolDefinition[] = createFileTools(workspace, {
    maxReadBytes: clampPositive(options.maxReadBytes, DEFAULT_MAX_READ_BYTES, MAX_READ_BYTES_LIMIT),
    readDefaultLimit: clampPositive(options.readDefaultLimit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT),
  });

  const shell = options.shell;
  if (shell?.enabled === true) {
    tools.push(
      createShellTool(workspace, {
        timeoutMs: clampPositive(shell.timeoutMs, DEFAULT_SHELL_TIMEOUT_MS, MAX_SHELL_TIMEOUT_MS),
        maxOutputBytes: clampPositive(
          options.maxOutputBytes,
          DEFAULT_MAX_OUTPUT_BYTES,
          MAX_OUTPUT_BYTES_LIMIT,
        ),
        inheritEnv: shell.inheritEnv === true,
        ...(shell.env !== undefined ? { env: shell.env } : {}),
      }),
    );
  }

  return tools;
}

function clampPositive(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(Math.floor(value), maximum);
}
