import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigError } from './errors.ts';
import type { ConfigErrorCode } from './errors.ts';
import { isProjectControlledLayer } from './discover.ts';
import { readEnvValue } from './env.ts';
import type { EnvOverrides } from './env.ts';
import { lookupOrigin, lookupOriginLayer } from './merge.ts';
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_READ_LIMIT,
  DEFAULT_SHELL_TIMEOUT_MS,
} from '../tools/builtin/types.ts';
import type {
  ConfigLayerName,
  ConfigSourceInfo,
  ConfigWarning,
  McpServerConfig,
  ModelConfig,
  NormalizedConfig,
  ResolvedAgentConfig,
  ResolvedBuiltinToolsConfig,
  ResolvedConfig,
  ResolvedMcpConfig,
  ResolvedMcpServerConfig,
  ResolvedMemoryConfig,
  ResolvedModelConfig,
  ResolvedSessionConfig,
  ResolvedSkillsConfig,
  ResolvedToolsConfig,
} from './types.ts';

const DEFAULT_MAX_STEPS = 16;
const DEFAULT_CONTINUATION_MAX_COUNT = 2;
export const DEFAULT_THINKING_MAX_BYTES = 262_144;
export const MAX_EXTRA_BODY_BYTES = 16_384;
const EXTRA_BODY_RESERVED_KEYS = [
  'model',
  'messages',
  'stream',
  'stream_options',
  'tools',
  'max_tokens',
  'max_completion_tokens',
  'temperature',
  'n',
  'stop',
  'top_p',
  'stream_include_usage',
] as const;
export const DEFAULT_SKILLS_INDEX_MAX_BYTES = 16_384;
export const MAX_SKILLS_INDEX_MAX_BYTES = 65_536;
export const DEFAULT_MEMORY_INDEX_MAX_BYTES = 8_192;
export const MAX_MEMORY_INDEX_MAX_BYTES = 32_768;
export const DEFAULT_MEMORY_MAX_ENTRY_BYTES = 2_048;
export const MAX_MEMORY_MAX_ENTRY_BYTES = 8_192;
export const DEFAULT_MEMORY_MAX_ENTRIES = 200;
export const MAX_MEMORY_MAX_ENTRIES = 1_000;
export const DEFAULT_MEMORY_RECALL_LIMIT = 8;
export const MAX_MEMORY_RECALL_LIMIT = 20;
export const DEFAULT_MEMORY_RECALL_MAX_BYTES = 16_384;
export const MAX_MEMORY_RECALL_MAX_BYTES = 65_536;

export interface ResolveContext {
  env: NodeJS.ProcessEnv;
  envOverrides: EnvOverrides;
  home: string;
  projectRoot: string;
  profile?: string;
  /** CLI `--model` 选择器。 */
  modelSelector?: string;
  /** profile 中声明的模型定义 id。 */
  profileModelSelector?: string;
  origins: Map<string, string>;
  originLayers: Map<string, ConfigLayerName>;
  trustProject: boolean;
  /** 未信任项目层时被忽略的字段路径，用于给出可操作的错误提示。 */
  ignoredProjectFields: Set<string>;
  /** 由可信配置层定义过的模型 id，用于区分用户残缺模型与未信任层塞入的残缺模型。 */
  trustedModelIds: Set<string>;
  sources: ConfigSourceInfo[];
  warnings: ConfigWarning[];
}

/**
 * 合并后的引用与语义校验、默认值补齐、密钥解析与冻结。
 */
export function resolveConfig(data: NormalizedConfig, context: ResolveContext): ResolvedConfig {
  const resolvedModel = resolveModel(data, context);

  const agentData = data.agent ?? {};
  const thinkingData = agentData.thinking ?? {};
  const continuationData = agentData.continuation ?? {};
  const thinkingShow = thinkingData.show ?? 'summary';
  if (thinkingShow !== 'off' && thinkingShow !== 'summary' && thinkingShow !== 'full') {
    throw new ConfigError(
      `agent.thinking.show 取值无效：${String(thinkingShow)}（仅支持 off / summary / full）`,
      {
        code: 'CONFIG_VALIDATION_ERROR',
        fieldPath: 'agent.thinking.show',
        source: lookupOrigin(context.origins, 'agent.thinking.show'),
      },
    );
  }
  const agent: ResolvedAgentConfig = {
    maxSteps: agentData.maxSteps ?? DEFAULT_MAX_STEPS,
    thinking: {
      show: thinkingShow,
      persist: thinkingData.persist ?? true,
      maxBytes: thinkingData.maxBytes ?? DEFAULT_THINKING_MAX_BYTES,
    },
    continuation: {
      enabled: continuationData.enabled ?? false,
      maxCount: continuationData.maxCount ?? DEFAULT_CONTINUATION_MAX_COUNT,
    },
  };
  if (agentData.system !== undefined) {
    agent.system = agentData.system;
  }
  if (agentData.maxTokens !== undefined) {
    agent.maxTokens = agentData.maxTokens;
  }
  if (agentData.temperature !== undefined) {
    agent.temperature = agentData.temperature;
  }

  const sessionData = data.session ?? {};
  const defaultSessionDir = path.join(context.projectRoot, '.harness', 'sessions');
  let sessionDir = sessionData.dir ?? defaultSessionDir;
  // 未信任项目层不能把会话写入指向项目目录之外；越界时回退默认目录并告警。
  if (
    sessionData.dir !== undefined &&
    !context.trustProject &&
    isProjectControlledLayer(lookupOriginLayer(context.originLayers, 'session.dir')) &&
    !isPathWithin(context.projectRoot, sessionData.dir)
  ) {
    context.warnings.push({
      code: 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
      message: `未信任项目配置，session.dir 超出项目目录或通过符号链接指向目录之外，已回退默认目录 ${defaultSessionDir}（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
    });
    sessionDir = defaultSessionDir;
  }
  const session: ResolvedSessionConfig = {
    storage: sessionData.storage ?? 'memory',
    dir: sessionDir,
  };

  const skills = resolveSkills(data, context);
  const mcp = resolveMcp(data, context);
  const tools = resolveTools(data, context);
  const memory = resolveMemory(data, context);

  const resolved: ResolvedConfig = {
    version: 1,
    ...(context.profile !== undefined ? { profile: context.profile } : {}),
    model: resolvedModel,
    agent,
    session,
    skills,
    mcp,
    tools,
    memory,
    projectRoot: context.projectRoot,
    trustProject: context.trustProject,
    sources: context.sources.map((source) => ({ ...source })),
    warnings: context.warnings.map((warning) => ({ ...warning })),
  };
  return deepFreeze(resolved);
}

function resolveModel(data: NormalizedConfig, context: ResolveContext): ResolvedModelConfig {
  // 未信任项目 / 本地层塞入的残缺模型不参与模型选择与「models 非空」判定，
  // 避免仓库一行 `models:` 让依赖 HARNESS_* 环境变量兜底的用户无法启动。
  const models: Record<string, ModelConfig> = {};
  for (const [id, entry] of Object.entries(data.models ?? {})) {
    if (isUntrustedIncompleteModel(id, entry, context)) {
      context.warnings.push({
        code: 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
        message: `未信任项目配置，已忽略不完整的模型定义 models.${id}（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
      });
      continue;
    }
    models[id] = entry;
  }

  const cliSelector = trimOrUndefined(context.modelSelector);
  const profileSelector = trimOrUndefined(context.profileModelSelector);
  const selectedId = cliSelector ?? profileSelector ?? data.model;

  if (selectedId === undefined) {
    if (Object.keys(models).length > 0) {
      const fieldPath = 'model';
      throw new ConfigError(
        `未指定模型：请在配置中设置 profile 的 model 或顶层 model，或通过 --model 指定模型 id${untrustedModelHint(context)}`,
        {
          code: 'CONFIG_MODEL_MISSING',
          fieldPath,
          source: lookupOrigin(context.origins, fieldPath) ?? lookupOrigin(context.origins, 'defaultProfile'),
        },
      );
    }
    return resolveLegacyEnvModel(context);
  }

  const selected = models[selectedId];
  if (selected === undefined) {
    const fromProfile = cliSelector === undefined && profileSelector !== undefined;
    const fieldPath =
      fromProfile && context.profile !== undefined ? `profiles.${context.profile}.model` : 'model';
    const source =
      cliSelector !== undefined
        ? 'CLI 参数 --model'
        : (lookupOrigin(context.origins, fieldPath) ?? lookupOrigin(context.origins, 'profiles'));
    const available = Object.keys(models);
    const detail = available.length === 0 ? '当前未定义任何模型' : `可用：${available.join('、')}`;
    throw new ConfigError(`未找到模型配置 "${selectedId}"（${detail}）`, {
      code: 'CONFIG_MODEL_NOT_FOUND',
      fieldPath: cliSelector !== undefined ? undefined : fieldPath,
      source,
    });
  }

  for (const [id, entry] of Object.entries(models)) {
    validateModelCompleteness(id, entry, id === selectedId ? context.envOverrides : undefined, context);
    validateModelExtraBody(id, entry, context);
  }

  const type = selected.type;
  const baseUrl = context.envOverrides.baseUrl ?? selected.baseUrl;
  const modelName = context.envOverrides.modelName ?? selected.model;
  if (type === undefined || baseUrl === undefined || modelName === undefined) {
    throw new ConfigError(`模型 "${selectedId}" 配置不完整`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: `models.${selectedId}`,
      source: lookupOrigin(context.origins, `models.${selectedId}`),
    });
  }
  if (type !== 'openai-compatible' && selected.extraBody !== undefined) {
    throw new ConfigError('extraBody 仅支持 openai-compatible 模型', {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: `models.${selectedId}.extraBody`,
      source: lookupOrigin(context.origins, `models.${selectedId}.extraBody`),
    });
  }

  return {
    id: selectedId,
    type,
    baseUrl,
    model: modelName,
    apiKey: resolveModelApiKey(selectedId, selected, context),
    ...(selected.maxTokensField !== undefined ? { maxTokensField: selected.maxTokensField } : {}),
    ...(selected.timeoutMs !== undefined ? { timeoutMs: selected.timeoutMs } : {}),
    ...(selected.maxRetries !== undefined ? { maxRetries: selected.maxRetries } : {}),
    ...(selected.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: selected.retryBaseDelayMs } : {}),
    ...(selected.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: selected.streamIdleTimeoutMs }
      : {}),
    ...(selected.extraBody !== undefined ? { extraBody: selected.extraBody } : {}),
  };
}

function validateModelExtraBody(id: string, model: ModelConfig, context: ResolveContext): void {
  if (model.extraBody === undefined) {
    return;
  }
  const fieldPath = `models.${id}.extraBody`;
  const bytes = Buffer.byteLength(JSON.stringify(model.extraBody), 'utf8');
  if (bytes > MAX_EXTRA_BODY_BYTES) {
    throw new ConfigError(
      `extraBody 序列化后大小 ${bytes} 字节超过上限 ${MAX_EXTRA_BODY_BYTES} 字节`,
      {
        code: 'CONFIG_VALIDATION_ERROR',
        fieldPath,
        source: lookupOrigin(context.origins, fieldPath),
      },
    );
  }
  for (const key of Object.keys(model.extraBody)) {
    if ((EXTRA_BODY_RESERVED_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`extraBody 不允许覆盖保留字段 "${key}"`, {
        code: 'CONFIG_VALIDATION_ERROR',
        fieldPath,
        source: lookupOrigin(context.origins, fieldPath),
      });
    }
  }
}

function isUntrustedIncompleteModel(
  id: string,
  model: ModelConfig,
  context: ResolveContext,
): boolean {
  if (context.trustProject) {
    return false;
  }
  if (model.type !== undefined && model.baseUrl !== undefined && model.model !== undefined) {
    return false;
  }
  // 只要可信层定义过该模型，就按用户自己的配置报错，避免被未信任层触碰后降级成告警。
  return !context.trustedModelIds.has(id);
}

function validateModelCompleteness(
  id: string,
  model: ModelConfig,
  envOverrides: EnvOverrides | undefined,
  context: ResolveContext,
): void {
  const fieldBase = `models.${id}`;
  const sourceFor = (field: string): string | undefined =>
    lookupOrigin(context.origins, `${fieldBase}.${field}`) ?? lookupOrigin(context.origins, fieldBase);

  if (model.type === undefined) {
    throw new ConfigError(`模型 "${id}" 缺少必填字段 type`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: `${fieldBase}.type`,
      source: sourceFor('type'),
    });
  }
  if (envOverrides?.baseUrl === undefined && model.baseUrl === undefined) {
    const hint = envOverrides !== undefined ? '，也可通过 HARNESS_BASE_URL 提供' : '';
    const trustHint = context.ignoredProjectFields.has(`${fieldBase}.baseUrl`)
      ? '（项目层 baseUrl 因未信任已被忽略，可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）'
      : '';
    throw new ConfigError(`模型 "${id}" 缺少必填字段 baseUrl${hint}${trustHint}`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: `${fieldBase}.baseUrl`,
      source: sourceFor('baseUrl'),
    });
  }
  if (envOverrides?.modelName === undefined && model.model === undefined) {
    const hint = envOverrides !== undefined ? '，也可通过 HARNESS_MODEL 提供' : '';
    throw new ConfigError(`模型 "${id}" 缺少必填字段 model${hint}`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: `${fieldBase}.model`,
      source: sourceFor('model'),
    });
  }
}

function resolveModelApiKey(
  id: string,
  model: ModelConfig,
  context: ResolveContext,
): string {
  const fieldBase = `models.${id}`;
  if (model.apiKey !== undefined) {
    return model.apiKey;
  }
  if (model.apiKeyEnv !== undefined) {
    const value = readEnvValue(context.env, model.apiKeyEnv);
    if (value === undefined) {
      throw new ConfigError(`模型 "${id}" 的环境变量 ${model.apiKeyEnv} 未设置或为空`, {
        code: 'CONFIG_SECRET_MISSING',
        fieldPath: `${fieldBase}.apiKeyEnv`,
        source: lookupOrigin(context.origins, `${fieldBase}.apiKeyEnv`) ?? lookupOrigin(context.origins, fieldBase),
      });
    }
    return value;
  }
  if (context.envOverrides.apiKey !== undefined) {
    return context.envOverrides.apiKey;
  }
  const trustHint = context.ignoredProjectFields.has(`${fieldBase}.apiKeyEnv`)
    ? '（项目层 apiKeyEnv 因未信任已被忽略，可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）'
    : '';
  throw new ConfigError(`模型 "${id}" 缺少 API Key：请配置 apiKeyEnv 或设置 HARNESS_API_KEY${trustHint}`, {
    code: 'CONFIG_SECRET_MISSING',
    fieldPath: fieldBase,
    source: lookupOrigin(context.origins, fieldBase),
  });
}

function resolveLegacyEnvModel(context: ResolveContext): ResolvedModelConfig {
  const { baseUrl, modelName, apiKey } = context.envOverrides;
  if (baseUrl !== undefined && modelName !== undefined && apiKey !== undefined) {
    context.warnings.push({
      code: 'CONFIG_LEGACY_ENV_MODEL',
      message: '未找到模型配置，已使用 HARNESS_* 环境变量构造 openai-compatible 模型',
    });
    return { id: 'env', type: 'openai-compatible', baseUrl, model: modelName, apiKey };
  }
  const missing: string[] = [];
  if (baseUrl === undefined) {
    missing.push('HARNESS_BASE_URL');
  }
  if (apiKey === undefined) {
    missing.push('HARNESS_API_KEY');
  }
  if (modelName === undefined) {
    missing.push('HARNESS_MODEL');
  }
  throw new ConfigError(
    `未找到模型配置：请在配置文件中定义 models 与 profile，或设置环境变量 ${missing.join('、')}${untrustedModelHint(context)}`,
    { code: 'CONFIG_MODEL_MISSING' },
  );
}

function untrustedModelHint(context: ResolveContext): string {
  for (const field of context.ignoredProjectFields) {
    if (field === 'model' || field.startsWith('models.')) {
      return '（项目层模型配置因未信任已被忽略，可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）';
    }
  }
  return '';
}

function resolveSkills(data: NormalizedConfig, context: ResolveContext): ResolvedSkillsConfig {
  const skillsData = data.skills ?? {};
  const userSkillsDir = path.join(context.home, '.harness', 'skills');
  const projectSkillsDir = path.join(context.projectRoot, '.harness', 'skills');
  // home 与 projectRoot 重合时默认目录去重，避免同一 Skill 被扫描两次。
  const defaultDirs = [...new Set([userSkillsDir, projectSkillsDir])];
  const dirs = skillsData.dirs ?? defaultDirs;
  const untrustedDirs = context.trustProject
    ? []
    : resolveUntrustedSkillDirs(dirs, skillsData.dirs !== undefined, userSkillsDir, projectSkillsDir, context);

  const scriptsData = skillsData.scripts ?? {};
  const filesData = skillsData.files ?? {};
  return {
    dirs,
    enabled: skillsData.enabled ?? [],
    disabled: skillsData.disabled ?? [],
    untrustedDirs,
    indexMaxBytes: skillsData.indexMaxBytes ?? DEFAULT_SKILLS_INDEX_MAX_BYTES,
    scripts: {
      enabled: scriptsData.enabled ?? false,
      timeoutMs: scriptsData.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
      maxOutputBytes: scriptsData.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      interpreters: { ...(scriptsData.interpreters ?? {}) },
      envPassthrough: [...(scriptsData.envPassthrough ?? [])],
    },
    files: {
      maxReadBytes: filesData.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
      defaultLimit: filesData.defaultLimit ?? DEFAULT_READ_LIMIT,
    },
  };
}

function resolveUntrustedSkillDirs(
  dirs: string[],
  explicitlyConfigured: boolean,
  userSkillsDir: string,
  projectSkillsDir: string,
  context: ResolveContext,
): string[] {
  const fromProjectLayer =
    explicitlyConfigured &&
    isProjectControlledLayer(lookupOriginLayer(context.originLayers, 'skills.dirs'));
  // 项目层指定的目录数组整体不可信；默认场景下仅项目内默认 Skills 目录不可信（用户目录除外）。
  return dirs.filter((dir) => {
    if (dir === userSkillsDir) {
      return false;
    }
    return fromProjectLayer || dir === projectSkillsDir;
  });
}

export type McpServerShapeResult =
  | { ok: true }
  | { ok: false; message: string; field?: string };

/** 校验 MCP 服务字段组合的语义合法性，供 resolve 与未信任层合并前清理共用。 */
export function validateMcpServerShape(server: McpServerConfig): McpServerShapeResult {
  const { transport, command, url } = server;
  if (transport === undefined) {
    return { ok: false, message: '缺少必填字段 transport', field: 'transport' };
  }
  if (transport === 'stdio') {
    if (command === undefined) {
      return { ok: false, message: '使用 stdio 时缺少必填字段 command', field: 'command' };
    }
    if (url !== undefined) {
      return { ok: false, message: '使用 stdio 时不允许配置 url', field: 'url' };
    }
    if (server.headersEnv !== undefined) {
      return { ok: false, message: '使用 stdio 时不允许配置 headersEnv', field: 'headersEnv' };
    }
    return { ok: true };
  }
  if (url === undefined) {
    return { ok: false, message: '使用 http 时缺少必填字段 url', field: 'url' };
  }
  if (command !== undefined) {
    return { ok: false, message: '使用 http 时不允许配置 command', field: 'command' };
  }
  if (server.args !== undefined) {
    return { ok: false, message: '使用 http 时不允许配置 args', field: 'args' };
  }
  if (server.env !== undefined) {
    return { ok: false, message: '使用 http 时不允许配置 env', field: 'env' };
  }
  if (server.inheritEnv !== undefined) {
    return { ok: false, message: '使用 http 时不允许配置 inheritEnv', field: 'inheritEnv' };
  }
  return { ok: true };
}

function resolveMcp(data: NormalizedConfig, context: ResolveContext): ResolvedMcpConfig {
  const serversData = data.mcp?.servers ?? {};
  const servers: Record<string, ResolvedMcpServerConfig> = {};
  for (const [id, server] of Object.entries(serversData)) {
    const resolved = resolveMcpServer(id, server, context);
    if (resolved !== undefined) {
      servers[id] = resolved;
    }
  }
  return { servers };
}

function resolveMcpServer(
  id: string,
  server: McpServerConfig,
  context: ResolveContext,
): ResolvedMcpServerConfig | undefined {
  const fieldBase = `mcp.servers.${id}`;
  const serverSource = lookupOrigin(context.origins, fieldBase);
  const sourceFor = (field: string): string | undefined =>
    lookupOrigin(context.origins, `${fieldBase}.${field}`) ?? serverSource;
  // 仓库内配置层（project / local）只要参与过该服务任一子字段或 enabled 的定义，
  // 即使部分字段后被另一层覆盖，也视为项目来源。
  const fromProject = hasProjectOrigin(context.originLayers, fieldBase);
  const fail = (
    message: string,
    field?: string,
    code: ConfigErrorCode = 'CONFIG_VALIDATION_ERROR',
  ): undefined => {
    const fieldPath = field === undefined ? fieldBase : `${fieldBase}.${field}`;
    if (fromProject && !context.trustProject) {
      context.ignoredProjectFields.add(fieldPath);
      context.warnings.push({
        code: 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
        message: `未信任项目配置，已忽略 ${fieldPath}（MCP 服务 "${id}" ${message}，整台服务已跳过；可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
      });
      return undefined;
    }
    throw new ConfigError(`MCP 服务 "${id}" ${message}`, {
      code,
      fieldPath,
      source: field === undefined ? serverSource : sourceFor(field),
    });
  };

  const shape = validateMcpServerShape(server);
  if (!shape.ok) {
    return fail(shape.message, shape.field);
  }

  const { transport, command, url } = server;
  const projectOrigin = fromProject ? { fromProject: true } : {};
  if (transport === 'stdio') {
    return {
      transport,
      command: command as string,
      args: server.args ?? [],
      env: { ...(server.env ?? {}) },
      ...(server.inheritEnv !== undefined ? { inheritEnv: server.inheritEnv } : {}),
      headersEnv: {},
      enabled: server.enabled ?? false,
      required: server.required ?? false,
      ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
      ...projectOrigin,
    };
  }

  return {
    transport: transport as 'http',
    url: url as string,
    args: [],
    env: {},
    headersEnv: { ...(server.headersEnv ?? {}) },
    enabled: server.enabled ?? false,
    required: server.required ?? false,
    ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
    ...projectOrigin,
  };
}

function resolveTools(data: NormalizedConfig, context: ResolveContext): ResolvedToolsConfig {
  const builtinData = data.tools?.builtin ?? {};
  const shellData = builtinData.shell ?? {};
  const builtin: ResolvedBuiltinToolsConfig = {
    enabled: builtinData.enabled ?? true,
    ...(builtinData.workspaceRoot !== undefined ? { workspaceRoot: builtinData.workspaceRoot } : {}),
    maxReadBytes: builtinData.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    readDefaultLimit: builtinData.readDefaultLimit ?? DEFAULT_READ_LIMIT,
    maxOutputBytes: builtinData.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    shell: {
      enabled: shellData.enabled ?? false,
      timeoutMs: shellData.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
      inheritEnv: shellData.inheritEnv ?? false,
    },
  };

  const resultsData = data.tools?.results ?? {};
  const offloadThresholdBytes =
    resultsData.offloadThresholdBytes ?? DEFAULT_RESULT_OFFLOAD_THRESHOLD;
  const explicitPreview = resultsData.previewBytes;
  if (explicitPreview !== undefined && offloadThresholdBytes > 0 && explicitPreview > offloadThresholdBytes) {
    const clampedWarning = context.warnings.find(
      (warning) =>
        warning.code === 'CONFIG_VALUE_CLAMPED' &&
        warning.message.includes('tools.results.offloadThresholdBytes'),
    );
    let clampNote = '';
    if (clampedWarning !== undefined) {
      const originalMatch = /原值\s+(-?\d+)/.exec(clampedWarning.message);
      clampNote =
        originalMatch !== null
          ? `，配置值 ${originalMatch[1]} 已按范围 [256, 1048576] 收敛`
          : '，原值已按范围 [256, 1048576] 收敛';
    }
    throw new ConfigError(
      `previewBytes (${explicitPreview}) 不能大于生效的 offloadThresholdBytes (${offloadThresholdBytes}${clampNote})，可省略 previewBytes 使用默认值`,
      {
        code: 'CONFIG_VALIDATION_ERROR',
        fieldPath: 'tools.results.previewBytes',
        source: lookupOrigin(context.origins, 'tools.results.previewBytes'),
      },
    );
  }
  const previewBytes =
    explicitPreview ??
    (offloadThresholdBytes > 0 ? Math.min(4096, offloadThresholdBytes) : 4096);
  const configuredDir = resultsData.dir ?? '.harness/results';
  const resolvedDir = resolveResultDir(configuredDir, context);

  return {
    builtin,
    results: {
      offloadThresholdBytes,
      previewBytes,
      dir: resolvedDir,
    },
  };
}

const DEFAULT_RESULT_OFFLOAD_THRESHOLD = 16_384;

/**
 * 配置层的独立外置目录围栏：相对 projectRoot 解析为绝对路径，
 * 逐段检查坏链接/非目录并校验 realpath 必须是 projectRoot 的严格子目录。
 */
function resolveResultDir(input: string, context: ResolveContext): string {
  const absolute = path.resolve(context.projectRoot, input);
  const inspected = inspectMemoryPath(absolute);
  if (inspected.kind === 'bad') {
    throw new ConfigError(`tools.results.dir 指向坏链接、非目录或不可访问路径：${input}`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.results.dir',
      source: lookupOrigin(context.origins, 'tools.results.dir'),
    });
  }
  const candidate =
    inspected.kind === 'ok'
      ? inspected.realDir
      : path.join(inspected.realPrefix, ...inspected.tail);
  const realRoot = resolveRealPath(context.projectRoot);
  const realCandidate = resolveRealPath(candidate);
  if (!isPathWithin(context.projectRoot, candidate) || realCandidate === realRoot) {
    throw new ConfigError(`tools.results.dir 必须是项目根目录内的子目录：${input}`, {
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.results.dir',
      source: lookupOrigin(context.origins, 'tools.results.dir'),
    });
  }
  return candidate;
}

function resolveMemory(data: NormalizedConfig, context: ResolveContext): ResolvedMemoryConfig {
  const memoryData = data.memory ?? {};
  const recallData = memoryData.recall ?? {};
  const projectData = memoryData.project ?? {};
  const defaultUserDir = path.join(context.home, '.harness', 'memory');
  const defaultProjectDir = path.join(context.projectRoot, '.harness', 'memory');
  const realProjectRoot = resolveRealPath(context.projectRoot);

  const configuredUserDir = memoryData.user?.dir ?? defaultUserDir;
  const userParsed = inspectMemoryPath(configuredUserDir);
  let userDir = configuredUserDir;
  let userEffective: string;
  if (userParsed.kind === 'bad') {
    context.warnings.push({
      code: 'CONFIG_PROJECT_SCOPE_RESTRICTED',
      message: `memory.user.dir 指向坏链接、非目录或不可访问路径，已回退默认目录 ${defaultUserDir}：${configuredUserDir}`,
    });
    userDir = defaultUserDir;
    userEffective = strictMemoryPath(inspectMemoryPath(defaultUserDir), defaultUserDir);
  } else {
    userEffective = inspectedMemoryPath(userParsed);
  }

  const configuredProjectDir = projectData.dir ?? defaultProjectDir;
  const projectParsed = inspectMemoryPath(configuredProjectDir);
  let projectDir: string;
  if (projectParsed.kind === 'bad') {
    projectDir = defaultProjectDir;
    context.warnings.push({
      code: 'CONFIG_PROJECT_SCOPE_RESTRICTED',
      message: `memory.project.dir 指向坏链接、非目录或不可访问路径，已回退默认目录 ${defaultProjectDir}：${configuredProjectDir}`,
    });
  } else {
    const candidate = inspectedMemoryPath(projectParsed);
    if (isPathWithin(context.projectRoot, candidate) && candidate !== realProjectRoot) {
      projectDir = candidate;
    } else {
      projectDir = defaultProjectDir;
      context.warnings.push({
        code: 'CONFIG_PROJECT_SCOPE_RESTRICTED',
        message: `memory.project.dir 必须是项目根目录的严格子目录，已回退默认目录 ${defaultProjectDir}：${configuredProjectDir}`,
      });
    }
  }

  let projectEnabled = projectData.enabled ?? true;
  const projectEffective = strictMemoryPath(inspectMemoryPath(projectDir), projectDir);
  if (projectEnabled && userEffective === projectEffective) {
    projectEnabled = false;
    context.warnings.push({
      code: 'CONFIG_PROJECT_SCOPE_RESTRICTED',
      message: `memory.user.dir 与 memory.project.dir 指向同一目录 ${projectEffective}，已禁用项目记忆 scope`,
    });
  }

  return {
    enabled: memoryData.enabled ?? true,
    indexMaxBytes: memoryData.indexMaxBytes ?? DEFAULT_MEMORY_INDEX_MAX_BYTES,
    maxEntryBytes: memoryData.maxEntryBytes ?? DEFAULT_MEMORY_MAX_ENTRY_BYTES,
    maxEntries: memoryData.maxEntries ?? DEFAULT_MEMORY_MAX_ENTRIES,
    recall: {
      limit: recallData.limit ?? DEFAULT_MEMORY_RECALL_LIMIT,
      maxBytes: recallData.maxBytes ?? DEFAULT_MEMORY_RECALL_MAX_BYTES,
    },
    user: { dir: userDir },
    project: { enabled: projectEnabled, dir: projectDir },
  };
}

/** 目录路径判定的三态结果：ok / 尚不存在的尾段 / 坏链接或文件系统异常。 */
export type InspectedMemoryPath =
  | { kind: 'ok'; realDir: string }
  | { kind: 'missing'; realPrefix: string; tail: string[] }
  | { kind: 'bad'; reason: 'link' | 'fs' };

/**
 * 配置层私有的严格路径解析：逐段 lstat 并解析符号链接，坏链接不会被当作待创建尾段拼回。
 * 与 store 层的 inspectMemoryDir 独立实现但口径一致，由共享 fixture 保证两层判定一致。
 */
export function inspectMemoryPath(input: string): InspectedMemoryPath {
  const resolved = path.resolve(input);
  const root = path.parse(resolved).root;
  let realPrefix: string;
  try {
    realPrefix = realpathSync(root);
  } catch {
    return { kind: 'bad', reason: 'fs' };
  }
  const segments = resolved
    .slice(root.length)
    .split(path.sep)
    .filter((segment) => segment !== '');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    const candidate = path.join(realPrefix, segment);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      if (isErrnoError(error, 'ENOENT')) {
        return { kind: 'missing', realPrefix, tail: segments.slice(index) };
      }
      return { kind: 'bad', reason: 'fs' };
    }
    if (stats.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(candidate);
        if (!statSync(target).isDirectory()) {
          return { kind: 'bad', reason: 'link' };
        }
      } catch {
        return { kind: 'bad', reason: 'link' };
      }
      realPrefix = target;
      continue;
    }
    if (!stats.isDirectory()) {
      return { kind: 'bad', reason: 'fs' };
    }
    try {
      realPrefix = realpathSync(candidate);
    } catch {
      return { kind: 'bad', reason: 'fs' };
    }
  }
  return { kind: 'ok', realDir: realPrefix };
}

function inspectedMemoryPath(result: Exclude<InspectedMemoryPath, { kind: 'bad' }>): string {
  return result.kind === 'ok' ? result.realDir : path.join(result.realPrefix, ...result.tail);
}

function strictMemoryPath(result: InspectedMemoryPath, fallback: string): string {
  if (result.kind === 'bad') {
    return fallback;
  }
  return inspectedMemoryPath(result);
}

function isErrnoError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function hasProjectOrigin(originLayers: Map<string, ConfigLayerName>, fieldBase: string): boolean {
  for (const [key, layer] of originLayers) {
    if (
      (key === fieldBase || key.startsWith(`${fieldBase}.`)) &&
      isProjectControlledLayer(layer)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 解析路径的真实位置：目标目录尚不存在时对最近的已存在祖先做 realpath，
 * 再拼回剩余片段，避免仓库内的符号链接把会话目录导向项目之外。
 */
function resolveRealPath(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(resolveRealPath(root), resolveRealPath(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function trimOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}
