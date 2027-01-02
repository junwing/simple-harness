/** 配置文件层级。 */
export type ConfigLayerName = 'user' | 'project' | 'local' | 'explicit';

/** 发现阶段得到的一个文件层。 */
export interface ConfigLayer {
  layer: ConfigLayerName;
  /** 配置文件绝对路径。 */
  filePath: string;
  /** 该层相对路径字段的解析基准目录。 */
  root: string;
  /** 是否允许字面量 apiKey；仅用户级与本地覆盖层允许。 */
  allowLiteralSecret: boolean;
}

/** 实际参与加载的配置文件来源。 */
export interface ConfigSourceInfo {
  layer: ConfigLayerName;
  path: string;
}

/** 加载过程中产生的非致命提示。 */
export interface ConfigWarning {
  code: string;
  message: string;
}

/** OpenAI 兼容 Provider 用于传递最大输出 token 的请求字段。 */
export type ModelMaxTokensField = 'max_tokens' | 'max_completion_tokens';

/** 模型连接定义；单层允许只写差异字段，合并后由 Resolve 校验完整性。 */
export interface ModelConfig {
  type?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  /** 显式指定最大 token 字段，默认按模型名推断。 */
  maxTokensField?: ModelMaxTokensField;
  /** 等待响应头超时（毫秒）；0 表示禁用，默认 60000。 */
  timeoutMs?: number;
  /** 429 / 5xx 与网络错误的最大重试次数，默认 2。 */
  maxRetries?: number;
  /** 指数退避基础间隔（毫秒），默认 300。 */
  retryBaseDelayMs?: number;
  /** 流式响应相邻事件的空闲超时（毫秒）；0 表示禁用，默认 60000。 */
  streamIdleTimeoutMs?: number;
  /** OpenAI 兼容请求体附加字段；不得包含保留核心字段。 */
  extraBody?: Record<string, unknown>;
}

export interface AgentThinkingConfig {
  show?: 'off' | 'summary' | 'full';
  persist?: boolean;
  maxBytes?: number;
}

export interface AgentContinuationConfig {
  enabled?: boolean;
  maxCount?: number;
}

export interface AgentConfig {
  system?: string;
  maxSteps?: number;
  maxTokens?: number;
  temperature?: number;
  thinking?: AgentThinkingConfig;
  continuation?: AgentContinuationConfig;
}

export interface SessionConfig {
  storage?: 'memory' | 'file';
  dir?: string;
}

export interface SkillsScriptsConfig {
  enabled?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  interpreters?: Record<string, string>;
  envPassthrough?: string[];
}

export interface SkillsFilesConfig {
  maxReadBytes?: number;
  defaultLimit?: number;
}

export interface SkillsConfig {
  dirs?: string[];
  enabled?: string[];
  disabled?: string[];
  indexMaxBytes?: number;
  scripts?: SkillsScriptsConfig;
  files?: SkillsFilesConfig;
}

export interface McpServerConfig {
  transport?: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** 是否让 stdio 子进程继承完整 process.env；默认 false，仅透传基础变量。 */
  inheritEnv?: boolean;
  url?: string;
  headersEnv?: Record<string, string>;
  enabled?: boolean;
  required?: boolean;
  timeoutMs?: number;
}

export interface McpConfig {
  servers?: Record<string, McpServerConfig>;
}

export interface ShellToolsConfig {
  enabled?: boolean;
  timeoutMs?: number;
  inheritEnv?: boolean;
}

export interface BuiltinToolsConfig {
  enabled?: boolean;
  /** 已按所在层基准目录解析为绝对路径。 */
  workspaceRoot?: string;
  maxReadBytes?: number;
  /** read_file 未传 limit 时的默认读取行数；默认 1000，上限 2000。 */
  readDefaultLimit?: number;
  maxOutputBytes?: number;
  shell?: ShellToolsConfig;
}

export interface ToolsResultsConfig {
  /** UTF-8 字节阈值；0 表示关闭外置。 */
  offloadThresholdBytes?: number;
  /** 占位文本保留的前缀字节数上限。 */
  previewBytes?: number;
  /** 外置文件目录；相对路径按 projectRoot 解析。 */
  dir?: string;
}

export interface ToolsConfig {
  builtin?: BuiltinToolsConfig;
  results?: ToolsResultsConfig;
}

export interface MemoryRecallConfig {
  /** 默认返回条数与单次上限；默认 8，上限 20。 */
  limit?: number;
  /** 单次召回输出总字节上限；默认 16384，上限 65536。 */
  maxBytes?: number;
}

export interface MemoryUserConfig {
  /** 用户级记忆目录；仅用户层 / 显式层可设置。 */
  dir?: string;
}

export interface MemoryProjectConfig {
  enabled?: boolean;
  dir?: string;
}

export interface MemoryConfig {
  enabled?: boolean;
  indexMaxBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
  recall?: MemoryRecallConfig;
  user?: MemoryUserConfig;
  project?: MemoryProjectConfig;
}

/** 运行时预设：选择模型并可覆盖其他配置段。 */
export interface ProfileConfig {
  model?: string;
  agent?: AgentConfig;
  session?: SessionConfig;
  skills?: SkillsConfig;
  mcp?: McpConfig;
  memory?: MemoryConfig;
}

/** 单层归一化并合并后的配置数据；路径字段已转为绝对路径。 */
export interface NormalizedConfig {
  version?: 1;
  defaultProfile?: string;
  model?: string;
  models?: Record<string, ModelConfig>;
  profiles?: Record<string, ProfileConfig>;
  agent?: AgentConfig;
  session?: SessionConfig;
  skills?: SkillsConfig;
  mcp?: McpConfig;
  tools?: ToolsConfig;
  memory?: MemoryConfig;
}

export interface ResolvedModelConfig {
  id: string;
  type: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokensField?: ModelMaxTokensField;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  streamIdleTimeoutMs?: number;
  extraBody?: Record<string, unknown>;
}

export interface ResolvedAgentThinkingConfig {
  show: 'off' | 'summary' | 'full';
  persist: boolean;
  maxBytes: number;
}

export interface ResolvedAgentContinuationConfig {
  enabled: boolean;
  maxCount: number;
}

export interface ResolvedAgentConfig {
  system?: string;
  maxSteps: number;
  maxTokens?: number;
  temperature?: number;
  thinking: ResolvedAgentThinkingConfig;
  continuation: ResolvedAgentContinuationConfig;
}

export interface ResolvedSessionConfig {
  storage: 'memory' | 'file';
  dir: string;
}

export interface ResolvedSkillsScriptsConfig {
  enabled: boolean;
  timeoutMs: number;
  maxOutputBytes: number;
  interpreters: Record<string, string>;
  envPassthrough: string[];
}

export interface ResolvedSkillsFilesConfig {
  maxReadBytes: number;
  defaultLimit: number;
}

export interface ResolvedSkillsConfig {
  dirs: string[];
  enabled: string[];
  disabled: string[];
  /** 来自未信任仓库内配置的目录：整体跳过加载，不注入提示词也不注册技能工具。 */
  untrustedDirs?: string[];
  /** 索引卡总量上限（字节）；默认 16384，上限 65536。 */
  indexMaxBytes: number;
  scripts: ResolvedSkillsScriptsConfig;
  files: ResolvedSkillsFilesConfig;
}

export interface ResolvedMcpServerConfig {
  transport: 'stdio' | 'http';
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** 是否让 stdio 子进程继承完整 process.env；默认 false。 */
  inheritEnv?: boolean;
  url?: string;
  headersEnv: Record<string, string>;
  enabled: boolean;
  required: boolean;
  timeoutMs?: number;
  /** 配置受项目级文件影响；服务需显式信任后才会连接。 */
  fromProject?: boolean;
}

export interface ResolvedMcpConfig {
  servers: Record<string, ResolvedMcpServerConfig>;
}

export interface ResolvedShellToolsConfig {
  enabled: boolean;
  timeoutMs: number;
  inheritEnv: boolean;
}

export interface ResolvedBuiltinToolsConfig {
  enabled: boolean;
  /** 已解析的绝对路径；未配置时由运行时决定默认工作区。 */
  workspaceRoot?: string;
  maxReadBytes: number;
  readDefaultLimit: number;
  maxOutputBytes: number;
  shell: ResolvedShellToolsConfig;
}

export interface ResolvedToolsResultsConfig {
  offloadThresholdBytes: number;
  previewBytes: number;
  dir: string;
}

export interface ResolvedToolsConfig {
  builtin: ResolvedBuiltinToolsConfig;
  results: ResolvedToolsResultsConfig;
}

export interface ResolvedMemoryConfig {
  enabled: boolean;
  indexMaxBytes: number;
  maxEntryBytes: number;
  maxEntries: number;
  recall: { limit: number; maxBytes: number };
  user: { dir: string };
  project: { enabled: boolean; dir: string };
}

/** 合并、校验、解析后的只读配置；运行时装配的唯一输入。 */
export interface ResolvedConfig {
  version: 1;
  profile?: string;
  model: ResolvedModelConfig;
  agent: ResolvedAgentConfig;
  session: ResolvedSessionConfig;
  skills: ResolvedSkillsConfig;
  mcp: ResolvedMcpConfig;
  tools: ResolvedToolsConfig;
  memory: ResolvedMemoryConfig;
  /** 配置发现阶段确定的项目根目录，用于会话、记忆与 Skills 的路径边界。 */
  projectRoot: string;
  /** 是否显式信任仓库内配置（project / local 层）中的模型连接、Skills 提示词与可执行扩展。 */
  trustProject: boolean;
  sources: ConfigSourceInfo[];
  warnings: ConfigWarning[];
}

export interface LoadHarnessConfigOptions {
  /** 工作目录，默认 `process.cwd()`。 */
  cwd?: string;
  /** 用户 home 目录，默认 `os.homedir()`；测试可注入。 */
  home?: string;
  /** 环境变量来源，默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 显式指定配置文件；同时禁用自动发现。 */
  configPath?: string;
  /** CLI `--profile` 选择器，优先级最高。 */
  profile?: string;
  /** CLI `--model` 选择器，优先级最高。 */
  model?: string;
  /** 是否发现配置文件，默认 true；设为 false 时仅使用环境变量与内置默认值。 */
  discover?: boolean;
  /** 显式信任项目级 Skill 工具与 stdio MCP 服务；默认 false，也可由 HARNESS_TRUST_PROJECT 开启。 */
  trustProject?: boolean;
}
