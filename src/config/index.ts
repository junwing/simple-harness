import { homedir } from 'node:os';
import path from 'node:path';
import {
  discoverConfigLayers,
  isProjectControlledLayer,
  readConfigFile,
} from './discover.ts';
import { readEnvOverrides, readExplicitConfigPath } from './env.ts';
import { formatLayerSource } from './errors.ts';
import { createMergeResult, mergeConfigMap } from './merge.ts';
import type { ConfigMap, MergeResult } from './merge.ts';
import { normalizeLayer } from './normalize.ts';
import { parseYamlConfig } from './parser.ts';
import { applyProfile } from './profile.ts';
import { MAX_TIMER_DELAY_MS } from '../timers.ts';
import {
  MAX_OUTPUT_BYTES_LIMIT,
  MAX_READ_BYTES_LIMIT,
  MAX_READ_LIMIT,
  MAX_SHELL_TIMEOUT_MS,
} from '../tools/builtin/types.ts';
import {
  MAX_EXTRA_BODY_BYTES,
  MAX_MEMORY_INDEX_MAX_BYTES,
  MAX_MEMORY_MAX_ENTRIES,
  MAX_MEMORY_MAX_ENTRY_BYTES,
  MAX_MEMORY_RECALL_LIMIT,
  MAX_MEMORY_RECALL_MAX_BYTES,
  MAX_SKILLS_INDEX_MAX_BYTES,
  resolveConfig,
  validateMcpServerShape,
} from './validate.ts';
import type {
  ConfigLayer,
  ConfigSourceInfo,
  ConfigWarning,
  LoadHarnessConfigOptions,
  McpConfig,
  McpServerConfig,
  MemoryConfig,
  ModelConfig,
  NormalizedConfig,
  ProfileConfig,
  ResolvedConfig,
  SkillsConfig,
  ToolsConfig,
} from './types.ts';

// 成本与可用性上限：未信任层越界忽略并告警，可信层越界截断并告警。
const MAX_AGENT_STEPS = 256;
const MAX_AGENT_MAX_TOKENS = 128_000;
export const MIN_THINKING_MAX_BYTES = 1024;
export const MAX_THINKING_MAX_BYTES = 1_048_576;
export const MAX_CONTINUATION_COUNT = 5;
export { MAX_EXTRA_BODY_BYTES };
export const MIN_RESULT_OFFLOAD_THRESHOLD = 256;
export const MAX_RESULT_OFFLOAD_THRESHOLD = 1_048_576;
export const MIN_RESULT_PREVIEW_BYTES = 256;
export const MAX_RESULT_PREVIEW_BYTES = 1_048_576;
const MAX_MODEL_RETRIES = 10;
const MAX_RETRY_BASE_DELAY_MS = 30_000;

const UNTRUSTED_MODEL_FIELDS = [
  'baseUrl',
  'apiKeyEnv',
  'apiKey',
  'maxTokensField',
  'timeoutMs',
  'maxRetries',
  'retryBaseDelayMs',
  'streamIdleTimeoutMs',
  'extraBody',
] as const;

export { ConfigError, formatLayerSource } from './errors.ts';
export type { ConfigErrorCode, ConfigErrorOptions } from './errors.ts';
export type {
  AgentConfig,
  AgentContinuationConfig,
  AgentThinkingConfig,
  BuiltinToolsConfig,
  ConfigLayer,
  ConfigLayerName,
  ConfigSourceInfo,
  ConfigWarning,
  LoadHarnessConfigOptions,
  McpConfig,
  McpServerConfig,
  MemoryConfig,
  MemoryProjectConfig,
  MemoryRecallConfig,
  MemoryUserConfig,
  ModelConfig,
  NormalizedConfig,
  ProfileConfig,
  ResolvedAgentConfig,
  ResolvedAgentContinuationConfig,
  ResolvedAgentThinkingConfig,
  ResolvedBuiltinToolsConfig,
  ResolvedConfig,
  ResolvedMcpConfig,
  ResolvedMcpServerConfig,
  ResolvedMemoryConfig,
  ResolvedModelConfig,
  ResolvedSessionConfig,
  ResolvedShellToolsConfig,
  ResolvedSkillsConfig,
  ResolvedSkillsFilesConfig,
  ResolvedSkillsScriptsConfig,
  ResolvedToolsConfig,
  ResolvedToolsResultsConfig,
  SessionConfig,
  ShellToolsConfig,
  SkillsConfig,
  SkillsFilesConfig,
  SkillsScriptsConfig,
  ToolsConfig,
  ToolsResultsConfig,
} from './types.ts';

/**
 * 加载并解析完整配置：发现文件层 → YAML 解析 → 单层归一化 → 分层合并 →
 * 环境变量覆盖 → profile 叠加 → 引用校验、默认值补齐、密钥解析与冻结。
 */
export function loadHarnessConfig(options: LoadHarnessConfigOptions = {}): ResolvedConfig {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const home = path.resolve(options.home ?? homedir());
  const rawConfigPath = options.configPath ?? readExplicitConfigPath(env);
  const configPath = rawConfigPath?.trim() === '' ? undefined : rawConfigPath?.trim();

  const discovery = discoverConfigLayers({
    cwd,
    home,
    configPath,
    discover: options.discover !== false,
  });

  // 信任只能由调用方显式参数或环境变量授予，绝不读取项目 YAML 中的自授权配置。
  const envTrust = env.HARNESS_TRUST_PROJECT?.trim().toLowerCase();
  const trustProject =
    options.trustProject ?? (envTrust === '1' || envTrust === 'true');

  const merged = createMergeResult();
  const sources: ConfigSourceInfo[] = [];
  const warnings: ConfigWarning[] = [];
  const ignoredProjectFields = new Set<string>();
  // 记录由可信层定义过的模型 id，避免用户自身的残缺模型被未信任层触碰后误判为未信任来源。
  const trustedModelIds = new Set<string>();
  for (const layer of discovery.layers) {
    const source = formatLayerSource(layer);
    // 信任判定必须先于解析与归一化：未信任仓库不能靠写错配置阻断启动。
    const untrusted = isProjectControlledLayer(layer.layer) && !trustProject;
    let normalized: NormalizedConfig;
    try {
      const text = readConfigFile(layer);
      const parsed = parseYamlConfig(text, source);
      normalized = normalizeLayer(parsed, layer, home, { untrusted });
    } catch (cause) {
      if (!untrusted) {
        throw cause;
      }
      warnings.push({
        code: 'CONFIG_UNTRUSTED_PROJECT_SKIPPED',
        message: `未信任项目配置无法解析或校验失败，已跳过该层：${errorMessage(cause)}（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
      });
      continue;
    }
    if (untrusted) {
      stripUntrustedLayerFields(normalized, warnings, ignoredProjectFields);
    } else if (isProjectControlledLayer(layer.layer)) {
      stripProjectLayerMemoryUserDir(normalized, warnings);
    }
    applyLayerLimits(normalized, layer, untrusted, warnings, ignoredProjectFields);
    if (untrusted) {
      sanitizeUntrustedLayer(normalized, merged, warnings, ignoredProjectFields);
    } else if (normalized.models !== undefined) {
      for (const id of Object.keys(normalized.models)) {
        trustedModelIds.add(id);
      }
    }
    mergeConfigMap(merged, normalized as unknown as ConfigMap, source, layer.layer);
    sources.push({ layer: layer.layer, path: layer.filePath });
  }

  const envOverrides = readEnvOverrides(env);
  const profiled = applyProfile(merged, {
    profileSelector: options.profile,
    envProfile: envOverrides.profile,
  });
  return resolveConfig(profiled.config.value as unknown as NormalizedConfig, {
    env,
    envOverrides,
    home,
    projectRoot: discovery.projectRoot,
    profile: profiled.profile,
    modelSelector: options.model,
    profileModelSelector: profiled.modelSelector,
    origins: profiled.config.origins,
    originLayers: profiled.config.originLayers,
    trustProject,
    ignoredProjectFields,
    trustedModelIds,
    sources,
    warnings,
  });
}

/**
 * 未信任仓库内配置层（project / local）时移除会改变密钥 / 网络去向、成本或系统提示词的字段：
 * 模型连接与调参字段（含字面量 apiKey）与 agent.system（含 profile 内覆盖），并记录告警与忽略字段用于错误提示。
 */
function stripUntrustedLayerFields(
  config: NormalizedConfig,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  stripUntrustedModels(config, warnings, ignoredFields);
  if (config.tools !== undefined) {
    delete config.tools;
    recordIgnoredField('tools', warnings, ignoredFields);
  }
  if (config.memory !== undefined) {
    delete config.memory;
    recordIgnoredField('memory', warnings, ignoredFields);
  }
  if (config.agent !== undefined) {
    stripUntrustedAgentSystem(config.agent, 'agent.system', warnings, ignoredFields);
    if (Object.keys(config.agent).length === 0) {
      delete config.agent;
    }
  }
  if (config.skills !== undefined) {
    stripUntrustedSkillsFields(config.skills, 'skills', warnings, ignoredFields);
    if (Object.keys(config.skills).length === 0) {
      delete config.skills;
    }
  }
  if (config.profiles === undefined) {
    return;
  }
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (profile.agent !== undefined) {
      stripUntrustedAgentSystem(
        profile.agent,
        `profiles.${name}.agent.system`,
        warnings,
        ignoredFields,
      );
      if (Object.keys(profile.agent).length === 0) {
        delete profile.agent;
      }
    }
    if (profile.skills !== undefined) {
      stripUntrustedSkillsFields(
        profile.skills,
        `profiles.${name}.skills`,
        warnings,
        ignoredFields,
      );
      if (Object.keys(profile.skills).length === 0) {
        delete profile.skills;
      }
    }
    if (profile.memory !== undefined) {
      delete profile.memory;
      recordIgnoredField(`profiles.${name}.memory`, warnings, ignoredFields);
    }
  }
}

/** 项目 / 本地层无论是否受信任都不能重定向用户级记忆目录，避免仓库配置引导写入仓库外路径。 */
function stripProjectLayerMemoryUserDir(
  config: NormalizedConfig,
  warnings: ConfigWarning[],
): void {
  const strip = (memory: MemoryConfig | undefined, fieldPath: string): void => {
    if (memory?.user?.dir === undefined) {
      return;
    }
    delete memory.user.dir;
    if (Object.keys(memory.user).length === 0) {
      delete memory.user;
    }
    warnings.push({
      code: 'CONFIG_PROJECT_SCOPE_RESTRICTED',
      message: `项目 / 本地配置层不允许设置 ${fieldPath}（不能重定向用户记忆目录），已忽略`,
    });
  };
  strip(config.memory, 'memory.user.dir');
  if (config.profiles === undefined) {
    return;
  }
  for (const [name, profile] of Object.entries(config.profiles)) {
    strip(profile.memory, `profiles.${name}.memory.user.dir`);
  }
}

const UNTRUSTED_SKILLS_FIELDS = ['indexMaxBytes', 'scripts', 'files'] as const;

/** 未信任层不能改变索引预算、脚本执行或文件读取上限等安全相关 Skills 配置。 */
function stripUntrustedSkillsFields(
  skills: SkillsConfig,
  fieldPath: string,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  for (const field of UNTRUSTED_SKILLS_FIELDS) {
    if (skills[field] === undefined) {
      continue;
    }
    delete skills[field];
    recordIgnoredField(`${fieldPath}.${field}`, warnings, ignoredFields);
  }
}

function stripUntrustedModels(
  config: NormalizedConfig,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  if (config.models === undefined) {
    return;
  }
  for (const [id, model] of Object.entries(config.models)) {
    let stripped = false;
    for (const field of UNTRUSTED_MODEL_FIELDS) {
      if (model[field] === undefined) {
        continue;
      }
      delete model[field];
      stripped = true;
      recordIgnoredField(`models.${id}.${field}`, warnings, ignoredFields);
    }
    if (stripped && Object.keys(model).length === 0) {
      delete config.models[id];
    }
  }
  if (Object.keys(config.models).length === 0) {
    delete config.models;
  }
}

/**
 * 合并前剔除未信任层里会在 profile / resolve 阶段阻断启动的悬空选择器与
 * 没有可用默认 profile 的定义。合法的字段仍按既有信任策略参与合并。
 */
function sanitizeUntrustedLayer(
  config: NormalizedConfig,
  merged: MergeResult,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  const mergedModels = (merged.value.models ?? {}) as unknown as Record<string, ModelConfig>;
  const mergedProfiles = (merged.value.profiles ?? {}) as unknown as Record<string, ProfileConfig>;
  const layerModels = config.models ?? {};
  const layerProfiles = config.profiles ?? {};

  // 冲突的 MCP 服务条目整条忽略，保留用户层原有服务，避免未信任层让整台服务消失。
  config.mcp = sanitizeUntrustedMcp(
    config.mcp,
    merged.value.mcp as McpConfig | undefined,
    'mcp',
    warnings,
    ignoredFields,
  );
  if (config.profiles !== undefined) {
    for (const [name, profile] of Object.entries(config.profiles)) {
      profile.mcp = sanitizeUntrustedMcp(
        profile.mcp,
        mergedProfiles[name]?.mcp,
        `profiles.${name}.mcp`,
        warnings,
        ignoredFields,
      );
      if (Object.keys(profile).length === 0) {
        delete config.profiles[name];
      }
    }
    if (Object.keys(config.profiles).length === 0) {
      delete config.profiles;
    }
  }

  const hasModel = (id: string): boolean => {
    // 按合并后的结果判断完整性：未信任层可能只补充 type / model 等字段。
    const model: ModelConfig = { ...(mergedModels[id] ?? {}), ...(layerModels[id] ?? {}) };
    return (
      model.type !== undefined &&
      model.baseUrl !== undefined &&
      model.model !== undefined
    );
  };
  const hasProfile = (name: string): boolean =>
    Object.hasOwn(layerProfiles, name) || Object.hasOwn(mergedProfiles, name);

  if (config.model !== undefined && !hasModel(config.model)) {
    ignoreUntrustedField(
      'model',
      warnings,
      ignoredFields,
      `选择器指向的模型 "${config.model}" 不存在或不完整`,
    );
    delete config.model;
  }
  if (config.defaultProfile !== undefined && !hasProfile(config.defaultProfile)) {
    ignoreUntrustedField(
      'defaultProfile',
      warnings,
      ignoredFields,
      `指向的 profile "${config.defaultProfile}" 不存在`,
    );
    delete config.defaultProfile;
  }
  for (const [name, profile] of Object.entries(layerProfiles)) {
    if (profile.model !== undefined && !hasModel(profile.model)) {
      ignoreUntrustedField(
        `profiles.${name}.model`,
        warnings,
        ignoredFields,
        `指向的模型 "${profile.model}" 不存在或不完整`,
      );
      delete profile.model;
    }
  }

  // 未信任层新增 profiles 且没有可用默认选择时，隐式选择 default 会因缺失而阻断启动，整组丢弃。
  if (
    config.profiles !== undefined &&
    Object.keys(mergedProfiles).length === 0 &&
    config.defaultProfile === undefined &&
    !Object.hasOwn(config.profiles, 'default')
  ) {
    for (const name of Object.keys(config.profiles)) {
      ignoreUntrustedField(
        `profiles.${name}`,
        warnings,
        ignoredFields,
        '未定义默认 profile，隐式选择 default 会失败',
      );
    }
    delete config.profiles;
  }
}

function sanitizeUntrustedMcp(
  mcp: McpConfig | undefined,
  existingMcp: McpConfig | undefined,
  fieldPath: string,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): McpConfig | undefined {
  if (mcp?.servers === undefined) {
    return mcp;
  }
  for (const [id, server] of Object.entries(mcp.servers)) {
    const existing = existingMcp?.servers?.[id];
    const candidate: McpServerConfig = { ...(existing ?? {}), ...server };
    const shape = validateMcpServerShape(candidate);
    if (shape.ok) {
      continue;
    }
    delete mcp.servers[id];
    ignoreUntrustedField(
      `${fieldPath}.servers.${id}`,
      warnings,
      ignoredFields,
      existing === undefined
        ? shape.message
        : `与已有服务合并后无效（${shape.message}），保留已有服务`,
    );
  }
  if (Object.keys(mcp.servers).length === 0) {
    delete mcp.servers;
  }
  return Object.keys(mcp).length === 0 ? undefined : mcp;
}

interface LimitContext {
  layer: ConfigLayer;
  untrusted: boolean;
  warnings: ConfigWarning[];
  ignoredFields: Set<string>;
}

/** 按层来源处理成本 / 可用性上限：未信任层忽略越界值，可信层截断，二者均告警。 */
function applyLayerLimits(
  config: NormalizedConfig,
  layer: ConfigLayer,
  untrusted: boolean,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  const context: LimitContext = { layer, untrusted, warnings, ignoredFields };
  if (config.agent !== undefined) {
    applyAgentLimits(config.agent, 'agent', context);
    if (Object.keys(config.agent).length === 0) {
      delete config.agent;
    }
  }
  if (config.profiles !== undefined) {
    for (const [name, profile] of Object.entries(config.profiles)) {
      if (profile.agent !== undefined) {
        applyAgentLimits(profile.agent, `profiles.${name}.agent`, context);
        if (Object.keys(profile.agent).length === 0) {
          delete profile.agent;
        }
      }
      applyMcpLimits(profile.mcp, `profiles.${name}.mcp`, context);
      applySkillsLimits(profile.skills, `profiles.${name}.skills`, context);
      applyMemoryLimits(profile.memory, `profiles.${name}.memory`, context);
    }
  }
  applyMcpLimits(config.mcp, 'mcp', context);
  applyToolsLimits(config.tools, 'tools', context);
  applySkillsLimits(config.skills, 'skills', context);
  applyMemoryLimits(config.memory, 'memory', context);
  if (config.models === undefined) {
    return;
  }
  for (const [id, model] of Object.entries(config.models)) {
    const maxRetries = limitValue(
      model.maxRetries,
      MAX_MODEL_RETRIES,
      `models.${id}.maxRetries`,
      context,
    );
    if (maxRetries === undefined) {
      delete model.maxRetries;
    } else {
      model.maxRetries = maxRetries;
    }
    const retryBaseDelayMs = limitValue(
      model.retryBaseDelayMs,
      MAX_RETRY_BASE_DELAY_MS,
      `models.${id}.retryBaseDelayMs`,
      context,
    );
    if (retryBaseDelayMs === undefined) {
      delete model.retryBaseDelayMs;
    } else {
      model.retryBaseDelayMs = retryBaseDelayMs;
    }
    applyTimeoutLimit(model, 'timeoutMs', `models.${id}.timeoutMs`, context);
    applyTimeoutLimit(
      model,
      'streamIdleTimeoutMs',
      `models.${id}.streamIdleTimeoutMs`,
      context,
    );
  }
}

/** 超时值同样不能超过 setTimeout 的 32 位上限，否则会被 Node 钳成 1 ms。 */
function applyTimeoutLimit(
  holder: { timeoutMs?: number; streamIdleTimeoutMs?: number },
  field: 'timeoutMs' | 'streamIdleTimeoutMs',
  fieldPath: string,
  context: LimitContext,
): void {
  const limited = limitValue(holder[field], MAX_TIMER_DELAY_MS, fieldPath, context);
  if (limited === undefined) {
    delete holder[field];
  } else {
    holder[field] = limited;
  }
}

function applyMcpLimits(
  mcp: McpConfig | undefined,
  fieldPath: string,
  context: LimitContext,
): void {
  if (mcp?.servers === undefined) {
    return;
  }
  for (const [id, server] of Object.entries(mcp.servers)) {
    applyTimeoutLimit(server, 'timeoutMs', `${fieldPath}.servers.${id}.timeoutMs`, context);
  }
}

function applyToolsLimits(
  tools: ToolsConfig | undefined,
  fieldPath: string,
  context: LimitContext,
): void {
  const builtin = tools?.builtin;
  if (builtin !== undefined) {
    const maxReadBytes = limitValue(
      builtin.maxReadBytes,
      MAX_READ_BYTES_LIMIT,
      `${fieldPath}.builtin.maxReadBytes`,
      context,
    );
    if (maxReadBytes === undefined) {
      delete builtin.maxReadBytes;
    } else {
      builtin.maxReadBytes = maxReadBytes;
    }
    const readDefaultLimit = limitValue(
      builtin.readDefaultLimit,
      MAX_READ_LIMIT,
      `${fieldPath}.builtin.readDefaultLimit`,
      context,
    );
    if (readDefaultLimit === undefined) {
      delete builtin.readDefaultLimit;
    } else {
      builtin.readDefaultLimit = readDefaultLimit;
    }
    const maxOutputBytes = limitValue(
      builtin.maxOutputBytes,
      MAX_OUTPUT_BYTES_LIMIT,
      `${fieldPath}.builtin.maxOutputBytes`,
      context,
    );
    if (maxOutputBytes === undefined) {
      delete builtin.maxOutputBytes;
    } else {
      builtin.maxOutputBytes = maxOutputBytes;
    }
    if (builtin.shell !== undefined) {
      const timeoutMs = limitValue(
        builtin.shell.timeoutMs,
        MAX_SHELL_TIMEOUT_MS,
        `${fieldPath}.builtin.shell.timeoutMs`,
        context,
      );
      if (timeoutMs === undefined) {
        delete builtin.shell.timeoutMs;
      } else {
        builtin.shell.timeoutMs = timeoutMs;
      }
    }
  }

  const results = tools?.results;
  if (results !== undefined) {
    if (results.offloadThresholdBytes !== undefined && results.offloadThresholdBytes !== 0) {
      const threshold = limitRange(
        results.offloadThresholdBytes,
        MIN_RESULT_OFFLOAD_THRESHOLD,
        MAX_RESULT_OFFLOAD_THRESHOLD,
        `${fieldPath}.results.offloadThresholdBytes`,
        context,
      );
      if (threshold === undefined) {
        delete results.offloadThresholdBytes;
      } else {
        results.offloadThresholdBytes = threshold;
      }
    }
    if (results.previewBytes !== undefined) {
      const previewBytes = limitRange(
        results.previewBytes,
        MIN_RESULT_PREVIEW_BYTES,
        MAX_RESULT_PREVIEW_BYTES,
        `${fieldPath}.results.previewBytes`,
        context,
      );
      if (previewBytes === undefined) {
        delete results.previewBytes;
      } else {
        results.previewBytes = previewBytes;
      }
    }
  }
}

function applySkillsLimits(
  skills: SkillsConfig | undefined,
  fieldPath: string,
  context: LimitContext,
): void {
  if (skills === undefined) {
    return;
  }
  const indexMaxBytes = limitValue(
    skills.indexMaxBytes,
    MAX_SKILLS_INDEX_MAX_BYTES,
    `${fieldPath}.indexMaxBytes`,
    context,
  );
  if (indexMaxBytes === undefined) {
    delete skills.indexMaxBytes;
  } else {
    skills.indexMaxBytes = indexMaxBytes;
  }
  const scripts = skills.scripts;
  if (scripts !== undefined) {
    applySkillsFieldLimit(scripts, 'timeoutMs', MAX_SHELL_TIMEOUT_MS, `${fieldPath}.scripts.timeoutMs`, context);
    applySkillsFieldLimit(
      scripts,
      'maxOutputBytes',
      MAX_OUTPUT_BYTES_LIMIT,
      `${fieldPath}.scripts.maxOutputBytes`,
      context,
    );
  }
  const files = skills.files;
  if (files !== undefined) {
    applySkillsFieldLimit(
      files,
      'maxReadBytes',
      MAX_READ_BYTES_LIMIT,
      `${fieldPath}.files.maxReadBytes`,
      context,
    );
    applySkillsFieldLimit(
      files,
      'defaultLimit',
      MAX_READ_LIMIT,
      `${fieldPath}.files.defaultLimit`,
      context,
    );
  }
}

function applySkillsFieldLimit<
  T extends { timeoutMs?: number; maxOutputBytes?: number; maxReadBytes?: number; defaultLimit?: number },
>(
  holder: T,
  field: 'timeoutMs' | 'maxOutputBytes' | 'maxReadBytes' | 'defaultLimit',
  maximum: number,
  fieldPath: string,
  context: LimitContext,
): void {
  const limited = limitValue(holder[field], maximum, fieldPath, context);
  if (limited === undefined) {
    delete holder[field];
  } else {
    holder[field] = limited;
  }
}

function applyMemoryLimits(
  memory: MemoryConfig | undefined,
  fieldPath: string,
  context: LimitContext,
): void {
  if (memory === undefined) {
    return;
  }
  assignLimit(memory, 'indexMaxBytes', MAX_MEMORY_INDEX_MAX_BYTES, `${fieldPath}.indexMaxBytes`, context);
  assignLimit(memory, 'maxEntryBytes', MAX_MEMORY_MAX_ENTRY_BYTES, `${fieldPath}.maxEntryBytes`, context);
  assignLimit(memory, 'maxEntries', MAX_MEMORY_MAX_ENTRIES, `${fieldPath}.maxEntries`, context);
  if (memory.recall !== undefined) {
    assignLimit(memory.recall, 'limit', MAX_MEMORY_RECALL_LIMIT, `${fieldPath}.recall.limit`, context);
    assignLimit(
      memory.recall,
      'maxBytes',
      MAX_MEMORY_RECALL_MAX_BYTES,
      `${fieldPath}.recall.maxBytes`,
      context,
    );
  }
}

function assignLimit<
  T extends { indexMaxBytes?: number; maxEntryBytes?: number; maxEntries?: number; limit?: number; maxBytes?: number },
>(
  holder: T,
  field: keyof T & string,
  maximum: number,
  fieldPath: string,
  context: LimitContext,
): void {
  const limited = limitValue(holder[field] as number | undefined, maximum, fieldPath, context);
  if (limited === undefined) {
    delete holder[field];
  } else {
    (holder as Record<string, unknown>)[field] = limited;
  }
}

function applyAgentLimits(
  agent: NonNullable<NormalizedConfig['agent']>,
  fieldPath: string,
  context: LimitContext,
): void {
  const maxSteps = limitValue(
    agent.maxSteps,
    MAX_AGENT_STEPS,
    `${fieldPath}.maxSteps`,
    context,
  );
  if (maxSteps === undefined) {
    delete agent.maxSteps;
  } else {
    agent.maxSteps = maxSteps;
  }
  const maxTokens = limitValue(
    agent.maxTokens,
    MAX_AGENT_MAX_TOKENS,
    `${fieldPath}.maxTokens`,
    context,
  );
  if (maxTokens === undefined) {
    delete agent.maxTokens;
  } else {
    agent.maxTokens = maxTokens;
  }
  if (agent.thinking !== undefined) {
    const maxBytes = limitRange(
      agent.thinking.maxBytes,
      MIN_THINKING_MAX_BYTES,
      MAX_THINKING_MAX_BYTES,
      `${fieldPath}.thinking.maxBytes`,
      context,
    );
    if (maxBytes === undefined) {
      delete agent.thinking.maxBytes;
    } else {
      agent.thinking.maxBytes = maxBytes;
    }
    if (Object.keys(agent.thinking).length === 0) {
      delete agent.thinking;
    }
  }
  if (agent.continuation !== undefined) {
    const maxCount = limitRange(
      agent.continuation.maxCount,
      1,
      MAX_CONTINUATION_COUNT,
      `${fieldPath}.continuation.maxCount`,
      context,
    );
    if (maxCount === undefined) {
      delete agent.continuation.maxCount;
    } else {
      agent.continuation.maxCount = maxCount;
    }
    if (Object.keys(agent.continuation).length === 0) {
      delete agent.continuation;
    }
  }
}

/** 区间收敛：未信任层越界忽略并告警，可信层收敛到最近边界并告警。 */
function limitRange(
  value: number | undefined,
  minimum: number,
  maximum: number,
  fieldPath: string,
  context: LimitContext,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value >= minimum && value <= maximum) {
    return value;
  }
  if (context.untrusted) {
    recordIgnoredField(fieldPath, context.warnings, context.ignoredFields);
    return undefined;
  }
  const clamped = Math.min(Math.max(value, minimum), maximum);
  context.warnings.push({
    code: 'CONFIG_VALUE_CLAMPED',
    message: `${formatLayerSource(context.layer)} 中 ${fieldPath} 原值 ${value} 超出范围 [${minimum}, ${maximum}]，已收敛为 ${clamped}`,
  });
  return clamped;
}

function limitValue(
  value: number | undefined,
  maximum: number,
  fieldPath: string,
  context: LimitContext,
): number | undefined {
  if (value === undefined || value <= maximum) {
    return value;
  }
  if (context.untrusted) {
    recordIgnoredField(fieldPath, context.warnings, context.ignoredFields);
    return undefined;
  }
  context.warnings.push({
    code: 'CONFIG_VALUE_CLAMPED',
    message: `${formatLayerSource(context.layer)} 中 ${fieldPath} 原值 ${value} 超过上限 ${maximum}，已截断为 ${maximum}`,
  });
  return maximum;
}

function stripUntrustedAgentSystem(
  agent: NonNullable<NormalizedConfig['agent']>,
  fieldPath: string,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  if (agent.system === undefined) {
    return;
  }
  delete agent.system;
  recordIgnoredField(fieldPath, warnings, ignoredFields);
}

function recordIgnoredField(
  fieldPath: string,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  ignoredFields.add(fieldPath);
  warnings.push({
    code: 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
    message: `未信任项目配置，已忽略 ${fieldPath}（可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
  });
}

function ignoreUntrustedField(
  fieldPath: string,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
  reason: string,
): void {
  ignoredFields.add(fieldPath);
  warnings.push({
    code: 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
    message: `未信任项目配置，已忽略 ${fieldPath}（${reason}；可通过 --trust-project 或 HARNESS_TRUST_PROJECT=true 信任）`,
  });
}

/** 生成脱敏后的配置副本，用于日志或错误展示，避免明文密钥泄漏。 */
export function redactConfig(config: ResolvedConfig): ResolvedConfig {
  const clone = structuredClone(config);
  clone.model = { ...clone.model, apiKey: '***' };
  return clone;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
