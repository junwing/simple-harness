import path from 'node:path';
import { validateValue } from '../tools/schema.ts';
import type { JsonSchema } from '../types.ts';
import { ConfigError, formatLayerSource } from './errors.ts';
import type { ConfigErrorCode } from './errors.ts';
import type {
  AgentConfig,
  AgentContinuationConfig,
  AgentThinkingConfig,
  BuiltinToolsConfig,
  ConfigLayer,
  McpConfig,
  McpServerConfig,
  MemoryConfig,
  MemoryProjectConfig,
  MemoryRecallConfig,
  MemoryUserConfig,
  ModelConfig,
  NormalizedConfig,
  ProfileConfig,
  SessionConfig,
  ShellToolsConfig,
  SkillsConfig,
  SkillsFilesConfig,
  SkillsScriptsConfig,
  ToolsConfig,
  ToolsResultsConfig,
} from './types.ts';

const TOP_LEVEL_KEYS = [
  'version',
  'defaultProfile',
  'model',
  'models',
  'profiles',
  'agent',
  'session',
  'skills',
  'mcp',
  'tools',
  'memory',
] as const;

const MODEL_KEYS = [
  'type',
  'baseUrl',
  'model',
  'apiKey',
  'apiKeyEnv',
  'maxTokensField',
  'timeoutMs',
  'maxRetries',
  'retryBaseDelayMs',
  'streamIdleTimeoutMs',
  'extraBody',
] as const;
const AGENT_KEYS = ['system', 'maxSteps', 'maxTokens', 'temperature', 'thinking', 'continuation'] as const;
const AGENT_THINKING_KEYS = ['show', 'persist', 'maxBytes'] as const;
const AGENT_CONTINUATION_KEYS = ['enabled', 'maxCount'] as const;
const SESSION_KEYS = ['storage', 'dir'] as const;
const SKILLS_KEYS = ['dirs', 'enabled', 'disabled', 'indexMaxBytes', 'scripts', 'files'] as const;
const SKILLS_SCRIPTS_KEYS = [
  'enabled',
  'timeoutMs',
  'maxOutputBytes',
  'interpreters',
  'envPassthrough',
] as const;
const SKILLS_FILES_KEYS = ['maxReadBytes', 'defaultLimit'] as const;
/** 内置脚本扩展名解释器映射不可被配置覆盖。 */
const BUILTIN_SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.sh']);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MCP_KEYS = ['servers'] as const;
const MCP_SERVER_KEYS = [
  'transport',
  'command',
  'args',
  'env',
  'inheritEnv',
  'url',
  'headersEnv',
  'enabled',
  'required',
  'timeoutMs',
] as const;
const TOOLS_KEYS = ['builtin', 'results'] as const;
const TOOLS_RESULTS_KEYS = ['offloadThresholdBytes', 'previewBytes', 'dir'] as const;
const BUILTIN_TOOLS_KEYS = [
  'enabled',
  'workspaceRoot',
  'maxReadBytes',
  'readDefaultLimit',
  'maxOutputBytes',
  'shell',
] as const;
const SHELL_TOOLS_KEYS = ['enabled', 'timeoutMs', 'inheritEnv'] as const;
const MEMORY_KEYS = [
  'enabled',
  'indexMaxBytes',
  'maxEntryBytes',
  'maxEntries',
  'recall',
  'user',
  'project',
] as const;
const MEMORY_RECALL_KEYS = ['limit', 'maxBytes'] as const;
const MEMORY_USER_KEYS = ['dir'] as const;
const MEMORY_PROJECT_KEYS = ['enabled', 'dir'] as const;
const PROFILE_KEYS = ['model', 'agent', 'session', 'skills', 'mcp', 'memory'] as const;
const PROFILE_FORBIDDEN_KEYS = ['version', 'models', 'profiles'] as const;

// 单层校验只约束类型与已有字段的非空性；必填字段完整性在合并后的 Resolve 阶段校验，
// 以允许项目层 / 本地层只覆盖命名映射中某个条目的差异字段。
const MODEL_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    apiKey: { type: 'string' },
    apiKeyEnv: { type: 'string' },
    maxTokensField: { type: 'string', enum: ['max_tokens', 'max_completion_tokens'] },
    timeoutMs: { type: 'integer' },
    maxRetries: { type: 'integer' },
    retryBaseDelayMs: { type: 'integer' },
    streamIdleTimeoutMs: { type: 'integer' },
    extraBody: { type: 'object', additionalProperties: true },
  },
};

const AGENT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    system: { type: 'string' },
    maxSteps: { type: 'integer' },
    maxTokens: { type: 'integer' },
    temperature: { type: 'number' },
    thinking: { type: 'object' },
    continuation: { type: 'object' },
  },
};

const AGENT_THINKING_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    show: { type: 'string' },
    persist: { type: 'boolean' },
    maxBytes: { type: 'integer' },
  },
};

const AGENT_CONTINUATION_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    maxCount: { type: 'integer' },
  },
};

const SESSION_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    storage: { type: 'string', enum: ['memory', 'file'] },
    dir: { type: 'string' },
  },
};

const SKILLS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    dirs: { type: 'array', items: { type: 'string' } },
    enabled: { type: 'array', items: { type: 'string' } },
    disabled: { type: 'array', items: { type: 'string' } },
    indexMaxBytes: { type: 'integer' },
    scripts: { type: 'object' },
    files: { type: 'object' },
  },
};

const SKILLS_SCRIPTS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    timeoutMs: { type: 'integer' },
    maxOutputBytes: { type: 'integer' },
    interpreters: { type: 'object' },
    envPassthrough: { type: 'array', items: { type: 'string' } },
  },
};

const SKILLS_FILES_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    maxReadBytes: { type: 'integer' },
    defaultLimit: { type: 'integer' },
  },
};

const MCP_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    servers: { type: 'object' },
  },
};

const MCP_SERVER_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    transport: { type: 'string', enum: ['stdio', 'http'] },
    command: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    env: { type: 'object' },
    inheritEnv: { type: 'boolean' },
    url: { type: 'string' },
    headersEnv: { type: 'object' },
    enabled: { type: 'boolean' },
    required: { type: 'boolean' },
    timeoutMs: { type: 'integer' },
  },
};

const TOOLS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    builtin: { type: 'object' },
    results: { type: 'object' },
  },
};

const TOOLS_RESULTS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    offloadThresholdBytes: { type: 'integer' },
    previewBytes: { type: 'integer' },
    dir: { type: 'string' },
  },
};

const BUILTIN_TOOLS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    workspaceRoot: { type: 'string' },
    maxReadBytes: { type: 'integer' },
    readDefaultLimit: { type: 'integer' },
    maxOutputBytes: { type: 'integer' },
    shell: { type: 'object' },
  },
};

const SHELL_TOOLS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    timeoutMs: { type: 'integer' },
    inheritEnv: { type: 'boolean' },
  },
};

const MEMORY_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    indexMaxBytes: { type: 'integer' },
    maxEntryBytes: { type: 'integer' },
    maxEntries: { type: 'integer' },
    recall: { type: 'object' },
    user: { type: 'object' },
    project: { type: 'object' },
  },
};

const MEMORY_RECALL_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    limit: { type: 'integer' },
    maxBytes: { type: 'integer' },
  },
};

const MEMORY_USER_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    dir: { type: 'string' },
  },
};

const MEMORY_PROJECT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    dir: { type: 'string' },
  },
};

export interface NormalizeLayerOptions {
  /** 未信任的项目 / 本地层：结构上允许字面量 apiKey 通过，交由信任闸门剥离并告警。 */
  untrusted?: boolean;
}

/**
 * 单层归一化：清理 null、校验结构与字段类型、落实密钥策略，
 * 并把路径字段按该层基准目录转为绝对路径。
 */
export function normalizeLayer(
  input: unknown,
  layer: ConfigLayer,
  home: string,
  options: NormalizeLayerOptions = {},
): NormalizedConfig {
  const cleaned = stripNullValues(input);
  if (!isRecord(cleaned)) {
    fail(layer, '配置根节点必须是对象');
  }
  checkUnknownKeys(layer, '', cleaned, TOP_LEVEL_KEYS);

  const result: NormalizedConfig = {};
  if (cleaned.version !== undefined) {
    assertSchema(layer, 'version', { type: 'integer' }, cleaned.version);
    if (cleaned.version !== 1) {
      fail(layer, `不支持的配置版本：${String(cleaned.version)}（当前仅支持 1）`, {
        code: 'CONFIG_VERSION_UNSUPPORTED',
        fieldPath: 'version',
      });
    }
    result.version = 1;
  }
  if (cleaned.defaultProfile !== undefined) {
    result.defaultProfile = takeNonEmptyString(layer, 'defaultProfile', cleaned.defaultProfile);
  }
  if (cleaned.model !== undefined) {
    result.model = takeNonEmptyString(layer, 'model', cleaned.model);
  }
  if (cleaned.models !== undefined) {
    result.models = normalizeModels(layer, cleaned.models, options.untrusted ?? false);
  }
  if (cleaned.profiles !== undefined) {
    result.profiles = normalizeProfiles(layer, cleaned.profiles, home);
  }
  if (cleaned.agent !== undefined) {
    result.agent = normalizeAgent(layer, 'agent', cleaned.agent);
  }
  if (cleaned.session !== undefined) {
    result.session = normalizeSession(layer, 'session', cleaned.session, home);
  }
  if (cleaned.skills !== undefined) {
    result.skills = normalizeSkills(layer, 'skills', cleaned.skills, home);
  }
  if (cleaned.mcp !== undefined) {
    result.mcp = normalizeMcp(layer, 'mcp', cleaned.mcp);
  }
  if (cleaned.tools !== undefined) {
    result.tools = normalizeTools(layer, 'tools', cleaned.tools, home);
  }
  if (cleaned.memory !== undefined) {
    result.memory = normalizeMemory(layer, 'memory', cleaned.memory, home);
  }
  return result;
}

function normalizeModels(
  layer: ConfigLayer,
  value: unknown,
  untrusted: boolean,
): Record<string, ModelConfig> {
  if (!isRecord(value)) {
    fail(layer, 'models 必须是对象', { fieldPath: 'models' });
  }
  const result: Record<string, ModelConfig> = {};
  for (const [rawId, rawEntry] of Object.entries(value)) {
    const fieldPath = `models.${rawId}`;
    const id = takeNonEmptyString(layer, fieldPath, rawId);
    if (Object.hasOwn(result, id)) {
      fail(layer, `模型 id "${id}" 重复`, { fieldPath });
    }
    if (!isRecord(rawEntry)) {
      fail(layer, '模型配置必须是对象', { fieldPath });
    }
    checkUnknownKeys(layer, fieldPath, rawEntry, MODEL_KEYS);
    assertSchema(layer, fieldPath, MODEL_SCHEMA, rawEntry);
    // 未信任层的明文 apiKey 留给信任闸门剥离并告警，避免一行配置阻断启动；
    // 受信任的项目层仍禁止明文 apiKey，从机制上防止误提交。
    if (!layer.allowLiteralSecret && !untrusted && Object.hasOwn(rawEntry, 'apiKey')) {
      fail(layer, '该配置层禁止明文 apiKey，请改用 apiKeyEnv', {
        code: 'CONFIG_SECRET_IN_PROJECT',
        fieldPath: `${fieldPath}.apiKey`,
      });
    }
    const entry: ModelConfig = {};
    if (rawEntry.type !== undefined) {
      entry.type = takeNonEmptyString(layer, `${fieldPath}.type`, rawEntry.type);
    }
    if (rawEntry.baseUrl !== undefined) {
      entry.baseUrl = takeNonEmptyString(layer, `${fieldPath}.baseUrl`, rawEntry.baseUrl);
    }
    if (rawEntry.model !== undefined) {
      entry.model = takeNonEmptyString(layer, `${fieldPath}.model`, rawEntry.model);
    }
    if (rawEntry.apiKey !== undefined) {
      entry.apiKey = takeNonEmptyString(layer, `${fieldPath}.apiKey`, rawEntry.apiKey);
    }
    if (rawEntry.apiKeyEnv !== undefined) {
      entry.apiKeyEnv = takeNonEmptyString(layer, `${fieldPath}.apiKeyEnv`, rawEntry.apiKeyEnv);
    }
    if (rawEntry.maxTokensField !== undefined) {
      if (rawEntry.maxTokensField !== 'max_tokens' && rawEntry.maxTokensField !== 'max_completion_tokens') {
        fail(layer, 'maxTokensField 仅支持 max_tokens 或 max_completion_tokens', {
          fieldPath: `${fieldPath}.maxTokensField`,
        });
      }
      entry.maxTokensField = rawEntry.maxTokensField;
    }
    if (rawEntry.timeoutMs !== undefined) {
      entry.timeoutMs = takeNonNegativeInteger(layer, `${fieldPath}.timeoutMs`, rawEntry.timeoutMs);
    }
    if (rawEntry.maxRetries !== undefined) {
      entry.maxRetries = takeNonNegativeInteger(layer, `${fieldPath}.maxRetries`, rawEntry.maxRetries);
    }
    if (rawEntry.retryBaseDelayMs !== undefined) {
      entry.retryBaseDelayMs = takeNonNegativeInteger(layer, `${fieldPath}.retryBaseDelayMs`, rawEntry.retryBaseDelayMs);
    }
    if (rawEntry.streamIdleTimeoutMs !== undefined) {
      entry.streamIdleTimeoutMs = takeNonNegativeInteger(
        layer,
        `${fieldPath}.streamIdleTimeoutMs`,
        rawEntry.streamIdleTimeoutMs,
      );
    }
    if (rawEntry.extraBody !== undefined) {
      if (!isRecord(rawEntry.extraBody)) {
        fail(layer, 'extraBody 必须是对象', { fieldPath: `${fieldPath}.extraBody` });
      }
      entry.extraBody = rawEntry.extraBody;
    }
    result[id] = entry;
  }
  return result;
}

function normalizeProfiles(
  layer: ConfigLayer,
  value: unknown,
  home: string,
): Record<string, ProfileConfig> {
  if (!isRecord(value)) {
    fail(layer, 'profiles 必须是对象', { fieldPath: 'profiles' });
  }
  const result: Record<string, ProfileConfig> = {};
  for (const [rawName, rawProfile] of Object.entries(value)) {
    const fieldPath = `profiles.${rawName}`;
    const name = takeNonEmptyString(layer, fieldPath, rawName);
    if (Object.hasOwn(result, name)) {
      fail(layer, `profile 名称 "${name}" 重复`, { fieldPath });
    }
    if (!isRecord(rawProfile)) {
      fail(layer, 'profile 配置必须是对象', { fieldPath });
    }
    for (const key of Object.keys(rawProfile)) {
      const keyPath = `${fieldPath}.${key}`;
      if ((PROFILE_FORBIDDEN_KEYS as readonly string[]).includes(key)) {
        fail(layer, `profile 中不允许定义字段 "${key}"`, { fieldPath: keyPath });
      }
      if (!(PROFILE_KEYS as readonly string[]).includes(key)) {
        throw new ConfigError(`未知配置项 "${key}"`, {
          code: 'CONFIG_UNKNOWN_KEY',
          source: formatLayerSource(layer),
          fieldPath: keyPath,
        });
      }
    }
    const profile: ProfileConfig = {};
    if (rawProfile.model !== undefined) {
      profile.model = takeNonEmptyString(layer, `${fieldPath}.model`, rawProfile.model);
    }
    if (rawProfile.agent !== undefined) {
      profile.agent = normalizeAgent(layer, `${fieldPath}.agent`, rawProfile.agent);
    }
    if (rawProfile.session !== undefined) {
      profile.session = normalizeSession(layer, `${fieldPath}.session`, rawProfile.session, home);
    }
    if (rawProfile.skills !== undefined) {
      profile.skills = normalizeSkills(layer, `${fieldPath}.skills`, rawProfile.skills, home);
    }
    if (rawProfile.mcp !== undefined) {
      profile.mcp = normalizeMcp(layer, `${fieldPath}.mcp`, rawProfile.mcp);
    }
    if (rawProfile.memory !== undefined) {
      profile.memory = normalizeMemory(layer, `${fieldPath}.memory`, rawProfile.memory, home);
    }
    result[name] = profile;
  }
  return result;
}

function normalizeAgent(layer: ConfigLayer, fieldPath: string, value: unknown): AgentConfig {
  if (!isRecord(value)) {
    fail(layer, 'agent 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, AGENT_KEYS);
  assertSchema(layer, fieldPath, AGENT_SCHEMA, value);

  const result: AgentConfig = {};
  if (value.system !== undefined) {
    result.system = takeString(layer, `${fieldPath}.system`, value.system);
  }
  // 上限由信任策略在合并前按层处理：未信任层越界忽略并告警，可信层截断并告警。
  if (value.maxSteps !== undefined) {
    result.maxSteps = takePositiveInteger(layer, `${fieldPath}.maxSteps`, value.maxSteps);
  }
  if (value.maxTokens !== undefined) {
    result.maxTokens = takePositiveInteger(layer, `${fieldPath}.maxTokens`, value.maxTokens);
  }
  if (value.temperature !== undefined) {
    result.temperature = takeFiniteNumber(layer, `${fieldPath}.temperature`, value.temperature);
  }
  if (value.thinking !== undefined) {
    result.thinking = normalizeAgentThinking(layer, `${fieldPath}.thinking`, value.thinking);
  }
  if (value.continuation !== undefined) {
    result.continuation = normalizeAgentContinuation(
      layer,
      `${fieldPath}.continuation`,
      value.continuation,
    );
  }
  return result;
}

function normalizeAgentContinuation(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): AgentContinuationConfig {
  if (!isRecord(value)) {
    fail(layer, 'agent.continuation 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, AGENT_CONTINUATION_KEYS);
  assertSchema(layer, fieldPath, AGENT_CONTINUATION_SCHEMA, value);

  const result: AgentContinuationConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.maxCount !== undefined) {
    result.maxCount = takePositiveInteger(layer, `${fieldPath}.maxCount`, value.maxCount);
  }
  return result;
}

function normalizeAgentThinking(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): AgentThinkingConfig {
  if (!isRecord(value)) {
    fail(layer, 'agent.thinking 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, AGENT_THINKING_KEYS);
  assertSchema(layer, fieldPath, AGENT_THINKING_SCHEMA, value);

  const result: AgentThinkingConfig = {};
  if (value.show !== undefined) {
    result.show = takeString(layer, `${fieldPath}.show`, value.show) as AgentThinkingConfig['show'];
  }
  if (value.persist !== undefined) {
    result.persist = takeBoolean(layer, `${fieldPath}.persist`, value.persist);
  }
  if (value.maxBytes !== undefined) {
    result.maxBytes = takePositiveInteger(layer, `${fieldPath}.maxBytes`, value.maxBytes);
  }
  return result;
}

function normalizeSession(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): SessionConfig {
  if (!isRecord(value)) {
    fail(layer, 'session 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, SESSION_KEYS);
  assertSchema(layer, fieldPath, SESSION_SCHEMA, value);

  const result: SessionConfig = {};
  if (value.storage !== undefined) {
    if (value.storage !== 'memory' && value.storage !== 'file') {
      fail(layer, 'storage 仅支持 memory 或 file', { fieldPath: `${fieldPath}.storage` });
    }
    result.storage = value.storage;
  }
  if (value.dir !== undefined) {
    const dir = takeNonEmptyString(layer, `${fieldPath}.dir`, value.dir);
    result.dir = resolveConfigPath(dir, layer.root, home);
  }
  return result;
}

function normalizeSkills(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): SkillsConfig {
  if (!isRecord(value)) {
    fail(layer, 'skills 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, SKILLS_KEYS);
  assertSchema(layer, fieldPath, SKILLS_SCHEMA, value);

  const result: SkillsConfig = {};
  if (value.dirs !== undefined) {
    result.dirs = takeNonEmptyStringArray(layer, `${fieldPath}.dirs`, value.dirs).map((dir) =>
      resolveConfigPath(dir, layer.root, home),
    );
  }
  if (value.enabled !== undefined) {
    result.enabled = takeNonEmptyStringArray(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.disabled !== undefined) {
    result.disabled = takeNonEmptyStringArray(layer, `${fieldPath}.disabled`, value.disabled);
  }
  if (value.indexMaxBytes !== undefined) {
    result.indexMaxBytes = takePositiveInteger(
      layer,
      `${fieldPath}.indexMaxBytes`,
      value.indexMaxBytes,
    );
  }
  if (value.scripts !== undefined) {
    result.scripts = normalizeSkillsScripts(layer, `${fieldPath}.scripts`, value.scripts);
  }
  if (value.files !== undefined) {
    result.files = normalizeSkillsFiles(layer, `${fieldPath}.files`, value.files);
  }
  return result;
}

function normalizeSkillsScripts(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): SkillsScriptsConfig {
  if (!isRecord(value)) {
    fail(layer, 'skills.scripts 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, SKILLS_SCRIPTS_KEYS);
  assertSchema(layer, fieldPath, SKILLS_SCRIPTS_SCHEMA, value);

  const result: SkillsScriptsConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.timeoutMs !== undefined) {
    result.timeoutMs = takePositiveInteger(layer, `${fieldPath}.timeoutMs`, value.timeoutMs);
  }
  if (value.maxOutputBytes !== undefined) {
    result.maxOutputBytes = takePositiveInteger(
      layer,
      `${fieldPath}.maxOutputBytes`,
      value.maxOutputBytes,
    );
  }
  if (value.interpreters !== undefined) {
    result.interpreters = takeInterpreterMap(layer, `${fieldPath}.interpreters`, value.interpreters);
  }
  if (value.envPassthrough !== undefined) {
    result.envPassthrough = takeEnvNameArray(
      layer,
      `${fieldPath}.envPassthrough`,
      value.envPassthrough,
    );
  }
  return result;
}

function normalizeSkillsFiles(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): SkillsFilesConfig {
  if (!isRecord(value)) {
    fail(layer, 'skills.files 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, SKILLS_FILES_KEYS);
  assertSchema(layer, fieldPath, SKILLS_FILES_SCHEMA, value);

  const result: SkillsFilesConfig = {};
  if (value.maxReadBytes !== undefined) {
    result.maxReadBytes = takePositiveInteger(
      layer,
      `${fieldPath}.maxReadBytes`,
      value.maxReadBytes,
    );
  }
  if (value.defaultLimit !== undefined) {
    result.defaultLimit = takePositiveInteger(
      layer,
      `${fieldPath}.defaultLimit`,
      value.defaultLimit,
    );
  }
  return result;
}

function takeInterpreterMap(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): Record<string, string> {
  if (!isRecord(value)) {
    fail(layer, '必须是扩展名到解释器的对象映射', { fieldPath });
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim().toLowerCase();
    if (!key.startsWith('.') || key.length < 2) {
      fail(layer, '解释器键必须是以 . 开头的扩展名', {
        fieldPath: `${fieldPath}.${rawKey}`,
      });
    }
    if (BUILTIN_SCRIPT_EXTENSIONS.has(key)) {
      fail(layer, `内置扩展名 ${key} 的解释器映射不可覆盖`, {
        fieldPath: `${fieldPath}.${rawKey}`,
      });
    }
    if (Object.hasOwn(result, key)) {
      fail(layer, `解释器扩展名 "${key}" 重复`, { fieldPath: `${fieldPath}.${rawKey}` });
    }
    result[key] = takeNonEmptyString(layer, `${fieldPath}.${rawKey}`, rawValue);
  }
  return result;
}

function takeEnvNameArray(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): string[] {
  const names = takeNonEmptyStringArray(layer, fieldPath, value);
  const result: string[] = [];
  for (const [index, name] of names.entries()) {
    if (!ENV_NAME_PATTERN.test(name)) {
      fail(layer, '必须是合法的环境变量名', { fieldPath: `${fieldPath}[${index}]` });
    }
    if (!result.includes(name)) {
      result.push(name);
    }
  }
  return result;
}

function normalizeMcp(layer: ConfigLayer, fieldPath: string, value: unknown): McpConfig {
  if (!isRecord(value)) {
    fail(layer, 'mcp 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MCP_KEYS);
  assertSchema(layer, fieldPath, MCP_SCHEMA, value);

  const result: McpConfig = {};
  if (value.servers !== undefined) {
    if (!isRecord(value.servers)) {
      fail(layer, 'mcp.servers 必须是对象', { fieldPath: `${fieldPath}.servers` });
    }
    const servers: Record<string, McpServerConfig> = {};
    for (const [rawId, rawServer] of Object.entries(value.servers)) {
      const serverPath = `${fieldPath}.servers.${rawId}`;
      const id = takeNonEmptyString(layer, serverPath, rawId);
      if (Object.hasOwn(servers, id)) {
        fail(layer, `MCP 服务 id "${id}" 重复`, { fieldPath: serverPath });
      }
      servers[id] = normalizeMcpServer(layer, serverPath, rawServer);
    }
    result.servers = servers;
  }
  return result;
}

function normalizeMcpServer(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): McpServerConfig {
  if (!isRecord(value)) {
    fail(layer, 'MCP 服务配置必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MCP_SERVER_KEYS);
  assertSchema(layer, fieldPath, MCP_SERVER_SCHEMA, value);

  const result: McpServerConfig = {};
  if (value.transport !== undefined) {
    if (value.transport !== 'stdio' && value.transport !== 'http') {
      fail(layer, 'transport 仅支持 stdio 或 http', { fieldPath: `${fieldPath}.transport` });
    }
    result.transport = value.transport;
  }
  if (value.command !== undefined) {
    result.command = takeNonEmptyString(layer, `${fieldPath}.command`, value.command);
  }
  if (value.args !== undefined) {
    result.args = takeStringArray(layer, `${fieldPath}.args`, value.args);
  }
  if (value.env !== undefined) {
    result.env = takeStringRecord(layer, `${fieldPath}.env`, value.env, { allowEmptyValues: true });
  }
  if (value.inheritEnv !== undefined) {
    result.inheritEnv = takeBoolean(layer, `${fieldPath}.inheritEnv`, value.inheritEnv);
  }
  if (value.url !== undefined) {
    result.url = takeNonEmptyString(layer, `${fieldPath}.url`, value.url);
  }
  if (value.headersEnv !== undefined) {
    result.headersEnv = takeStringRecord(layer, `${fieldPath}.headersEnv`, value.headersEnv, {
      allowEmptyValues: false,
    });
  }
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.required !== undefined) {
    result.required = takeBoolean(layer, `${fieldPath}.required`, value.required);
  }
  if (value.timeoutMs !== undefined) {
    result.timeoutMs = takePositiveInteger(layer, `${fieldPath}.timeoutMs`, value.timeoutMs);
  }
  return result;
}

function normalizeTools(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): ToolsConfig {
  if (!isRecord(value)) {
    fail(layer, 'tools 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, TOOLS_KEYS);
  assertSchema(layer, fieldPath, TOOLS_SCHEMA, value);

  const result: ToolsConfig = {};
  if (value.builtin !== undefined) {
    result.builtin = normalizeBuiltinTools(layer, `${fieldPath}.builtin`, value.builtin, home);
  }
  if (value.results !== undefined) {
    result.results = normalizeToolsResults(layer, `${fieldPath}.results`, value.results);
  }
  return result;
}

function normalizeToolsResults(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): ToolsResultsConfig {
  if (!isRecord(value)) {
    fail(layer, 'tools.results 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, TOOLS_RESULTS_KEYS);
  assertSchema(layer, fieldPath, TOOLS_RESULTS_SCHEMA, value);

  const result: ToolsResultsConfig = {};
  if (value.offloadThresholdBytes !== undefined) {
    result.offloadThresholdBytes = takeNonNegativeInteger(
      layer,
      `${fieldPath}.offloadThresholdBytes`,
      value.offloadThresholdBytes,
    );
  }
  if (value.previewBytes !== undefined) {
    result.previewBytes = takePositiveInteger(
      layer,
      `${fieldPath}.previewBytes`,
      value.previewBytes,
    );
  }
  if (value.dir !== undefined) {
    result.dir = takeNonEmptyString(layer, `${fieldPath}.dir`, value.dir);
  }
  return result;
}

function normalizeBuiltinTools(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): BuiltinToolsConfig {
  if (!isRecord(value)) {
    fail(layer, 'tools.builtin 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, BUILTIN_TOOLS_KEYS);
  assertSchema(layer, fieldPath, BUILTIN_TOOLS_SCHEMA, value);

  const result: BuiltinToolsConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.workspaceRoot !== undefined) {
    const workspaceRoot = takeNonEmptyString(
      layer,
      `${fieldPath}.workspaceRoot`,
      value.workspaceRoot,
    );
    result.workspaceRoot = resolveConfigPath(workspaceRoot, layer.root, home);
  }
  if (value.maxReadBytes !== undefined) {
    result.maxReadBytes = takePositiveInteger(layer, `${fieldPath}.maxReadBytes`, value.maxReadBytes);
  }
  if (value.readDefaultLimit !== undefined) {
    result.readDefaultLimit = takePositiveInteger(
      layer,
      `${fieldPath}.readDefaultLimit`,
      value.readDefaultLimit,
    );
  }
  if (value.maxOutputBytes !== undefined) {
    result.maxOutputBytes = takePositiveInteger(
      layer,
      `${fieldPath}.maxOutputBytes`,
      value.maxOutputBytes,
    );
  }
  if (value.shell !== undefined) {
    result.shell = normalizeShellTools(layer, `${fieldPath}.shell`, value.shell);
  }
  return result;
}

function normalizeMemory(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): MemoryConfig {
  if (!isRecord(value)) {
    fail(layer, 'memory 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MEMORY_KEYS);
  assertSchema(layer, fieldPath, MEMORY_SCHEMA, value);

  const result: MemoryConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.indexMaxBytes !== undefined) {
    result.indexMaxBytes = takePositiveInteger(
      layer,
      `${fieldPath}.indexMaxBytes`,
      value.indexMaxBytes,
    );
  }
  if (value.maxEntryBytes !== undefined) {
    result.maxEntryBytes = takePositiveInteger(
      layer,
      `${fieldPath}.maxEntryBytes`,
      value.maxEntryBytes,
    );
  }
  if (value.maxEntries !== undefined) {
    result.maxEntries = takePositiveInteger(layer, `${fieldPath}.maxEntries`, value.maxEntries);
  }
  if (value.recall !== undefined) {
    result.recall = normalizeMemoryRecall(layer, `${fieldPath}.recall`, value.recall);
  }
  if (value.user !== undefined) {
    result.user = normalizeMemoryUser(layer, `${fieldPath}.user`, value.user, home);
  }
  if (value.project !== undefined) {
    result.project = normalizeMemoryProject(layer, `${fieldPath}.project`, value.project, home);
  }
  return result;
}

function normalizeMemoryRecall(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): MemoryRecallConfig {
  if (!isRecord(value)) {
    fail(layer, 'memory.recall 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MEMORY_RECALL_KEYS);
  assertSchema(layer, fieldPath, MEMORY_RECALL_SCHEMA, value);

  const result: MemoryRecallConfig = {};
  if (value.limit !== undefined) {
    result.limit = takePositiveInteger(layer, `${fieldPath}.limit`, value.limit);
  }
  if (value.maxBytes !== undefined) {
    result.maxBytes = takePositiveInteger(layer, `${fieldPath}.maxBytes`, value.maxBytes);
  }
  return result;
}

function normalizeMemoryUser(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): MemoryUserConfig {
  if (!isRecord(value)) {
    fail(layer, 'memory.user 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MEMORY_USER_KEYS);
  assertSchema(layer, fieldPath, MEMORY_USER_SCHEMA, value);

  const result: MemoryUserConfig = {};
  if (value.dir !== undefined) {
    const dir = takeNonEmptyString(layer, `${fieldPath}.dir`, value.dir);
    result.dir = resolveConfigPath(dir, layer.root, home);
  }
  return result;
}

function normalizeMemoryProject(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  home: string,
): MemoryProjectConfig {
  if (!isRecord(value)) {
    fail(layer, 'memory.project 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, MEMORY_PROJECT_KEYS);
  assertSchema(layer, fieldPath, MEMORY_PROJECT_SCHEMA, value);

  const result: MemoryProjectConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.dir !== undefined) {
    const dir = takeNonEmptyString(layer, `${fieldPath}.dir`, value.dir);
    result.dir = resolveConfigPath(dir, layer.root, home);
  }
  return result;
}

function normalizeShellTools(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
): ShellToolsConfig {
  if (!isRecord(value)) {
    fail(layer, 'tools.builtin.shell 必须是对象', { fieldPath });
  }
  checkUnknownKeys(layer, fieldPath, value, SHELL_TOOLS_KEYS);
  assertSchema(layer, fieldPath, SHELL_TOOLS_SCHEMA, value);

  const result: ShellToolsConfig = {};
  if (value.enabled !== undefined) {
    result.enabled = takeBoolean(layer, `${fieldPath}.enabled`, value.enabled);
  }
  if (value.timeoutMs !== undefined) {
    result.timeoutMs = takePositiveInteger(layer, `${fieldPath}.timeoutMs`, value.timeoutMs);
  }
  if (value.inheritEnv !== undefined) {
    result.inheritEnv = takeBoolean(layer, `${fieldPath}.inheritEnv`, value.inheritEnv);
  }
  return result;
}

function assertSchema(
  layer: ConfigLayer,
  fieldPath: string,
  schema: JsonSchema,
  value: unknown,
): void {
  const result = validateValue(schema, value);
  const first = result.errors[0];
  if (first === undefined) {
    return;
  }
  const rawPath = first.split(':', 1)[0] ?? '$';
  const errorPath = toFieldPath(fieldPath, rawPath);
  const detail = first
    .replace(/^\$/, fieldPath)
    .replace(/expected (\w+), got (\w+)/, '期望 $1，实际为 $2')
    .replace('required property is missing', '缺少必填字段')
    .replace('value is not in enum', '取值不在允许范围内');
  fail(layer, `配置类型或取值不正确：${detail}`, { fieldPath: errorPath });
}

function toFieldPath(basePath: string, rawPath: string): string {
  const suffix = rawPath.replace(/^\$\.?/, '');
  if (suffix === '') {
    return basePath;
  }
  if (suffix.startsWith('[')) {
    return `${basePath}${suffix}`;
  }
  return basePath === '' ? suffix : `${basePath}.${suffix}`;
}

function checkUnknownKeys(
  layer: ConfigLayer,
  basePath: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) {
      continue;
    }
    const fieldPath = basePath === '' ? key : `${basePath}.${key}`;
    throw new ConfigError(`未知配置项 "${key}"`, {
      code: 'CONFIG_UNKNOWN_KEY',
      source: formatLayerSource(layer),
      fieldPath,
    });
  }
}

function fail(
  layer: ConfigLayer,
  message: string,
  options: { code?: ConfigErrorCode; fieldPath?: string } = {},
): never {
  throw new ConfigError(message, {
    code: options.code ?? 'CONFIG_VALIDATION_ERROR',
    source: formatLayerSource(layer),
    fieldPath: options.fieldPath,
  });
}

function takeString(layer: ConfigLayer, fieldPath: string, value: unknown): string {
  if (typeof value !== 'string') {
    fail(layer, '必须是字符串', { fieldPath });
  }
  return value;
}

function takeNonEmptyString(layer: ConfigLayer, fieldPath: string, value: unknown): string {
  if (typeof value !== 'string') {
    fail(layer, '必须是非空字符串', { fieldPath });
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    fail(layer, '必须是非空字符串', { fieldPath });
  }
  return trimmed;
}

function takeStringArray(layer: ConfigLayer, fieldPath: string, value: unknown): string[] {
  if (!Array.isArray(value)) {
    fail(layer, '必须是字符串数组', { fieldPath });
  }
  return value.map((item, index) => takeString(layer, `${fieldPath}[${index}]`, item));
}

function takeNonEmptyStringArray(layer: ConfigLayer, fieldPath: string, value: unknown): string[] {
  if (!Array.isArray(value)) {
    fail(layer, '必须是字符串数组', { fieldPath });
  }
  return value.map((item, index) =>
    takeNonEmptyString(layer, `${fieldPath}[${index}]`, item),
  );
}

function takeStringRecord(
  layer: ConfigLayer,
  fieldPath: string,
  value: unknown,
  options: { allowEmptyValues: boolean },
): Record<string, string> {
  if (!isRecord(value)) {
    fail(layer, '必须是键值均为字符串的对象', { fieldPath });
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim();
    if (key === '') {
      fail(layer, '键不能为空', { fieldPath });
    }
    if (typeof rawValue !== 'string') {
      fail(layer, '值必须是字符串', { fieldPath: `${fieldPath}.${rawKey}` });
    }
    const trimmedValue = rawValue.trim();
    if (!options.allowEmptyValues && trimmedValue === '') {
      fail(layer, '值不能为空', { fieldPath: `${fieldPath}.${rawKey}` });
    }
    result[key] = options.allowEmptyValues ? rawValue : trimmedValue;
  }
  return result;
}

function takePositiveInteger(layer: ConfigLayer, fieldPath: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(layer, '必须是大于等于 1 的整数', { fieldPath });
  }
  return value;
}

function takeNonNegativeInteger(layer: ConfigLayer, fieldPath: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(layer, '必须是大于等于 0 的整数', { fieldPath });
  }
  return value;
}

function takeFiniteNumber(layer: ConfigLayer, fieldPath: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(layer, '必须是有限数值', { fieldPath });
  }
  return value;
}

function takeBoolean(layer: ConfigLayer, fieldPath: string, value: unknown): boolean {
  if (typeof value !== 'boolean') {
    fail(layer, '必须是布尔值', { fieldPath });
  }
  return value;
}

/** 展开 `~` 并按该层基准目录转为绝对路径。 */
function resolveConfigPath(value: string, root: string, home: string): string {
  let expanded = value;
  if (value === '~') {
    expanded = home;
  } else if (value.startsWith('~/')) {
    expanded = path.join(home, value.slice(2));
  }
  return path.resolve(root, expanded);
}

/** `null` 视为未定义：递归移除对象中的 null 属性，避免覆盖低层值。 */
function stripNullValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripNullValues(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === null || child === undefined) {
      continue;
    }
    result[key] = stripNullValues(child);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
