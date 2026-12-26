/** 内置默认工具的名称列表；顺序即注册顺序。 */
export const BUILTIN_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'delete_file',
  'run_shell',
] as const;

export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

export const DEFAULT_MAX_READ_BYTES = 262_144;
/** read_file 默认读取行数；可通过 tools.builtin.readDefaultLimit 配置。 */
export const DEFAULT_READ_LIMIT = 1000;
export const MAX_READ_LIMIT = 2000;
export const DEFAULT_MAX_OUTPUT_BYTES = 131_072;
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
export const MAX_SHELL_TIMEOUT_MS = 600_000;
export const MAX_READ_BYTES_LIMIT = 4 * 1024 * 1024;
export const MAX_OUTPUT_BYTES_LIMIT = 1024 * 1024;

export interface BuiltinShellOptions {
  /** 是否注册 run_shell；默认 false。 */
  enabled?: boolean;
  /** 单次命令超时上限（毫秒）；默认 120000，上限 600000。 */
  timeoutMs?: number;
  /** 是否让子进程继承完整 process.env；默认 false，仅透传基础白名单。 */
  inheritEnv?: boolean;
  /** 测试注入用环境变量来源，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

/** 创建内置工具集的选项；workspaceRoot 必须是已存在目录。 */
export interface BuiltinToolsOptions {
  workspaceRoot: string;
  /** 单次读取输出的最大字节数；默认 256 KiB。 */
  maxReadBytes?: number;
  /** 单次 read_file 未传 limit 时的默认读取行数；默认 1000，上限 2000。 */
  readDefaultLimit?: number;
  /** Shell 捕获输出（stdout + stderr）的最大字节数；默认 128 KiB。 */
  maxOutputBytes?: number;
  shell?: BuiltinShellOptions;
}
