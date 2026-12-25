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
import type { ConfigMap } from './merge.ts';
import { normalizeLayer } from './normalize.ts';
import { parseYamlConfig } from './parser.ts';
import { applyProfile } from './profile.ts';
import { resolveConfig } from './validate.ts';
import type {
  ConfigSourceInfo,
  ConfigWarning,
  LoadHarnessConfigOptions,
  NormalizedConfig,
  ResolvedConfig,
} from './types.ts';

export { ConfigError, formatLayerSource } from './errors.ts';
export type { ConfigErrorCode, ConfigErrorOptions } from './errors.ts';
export type {
  AgentConfig,
  ConfigLayer,
  ConfigLayerName,
  ConfigSourceInfo,
  ConfigWarning,
  LoadHarnessConfigOptions,
  McpConfig,
  McpServerConfig,
  ModelConfig,
  NormalizedConfig,
  ProfileConfig,
  ResolvedAgentConfig,
  ResolvedConfig,
  ResolvedMcpConfig,
  ResolvedMcpServerConfig,
  ResolvedModelConfig,
  ResolvedSessionConfig,
  ResolvedSkillsConfig,
  SessionConfig,
  SkillsConfig,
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
  for (const layer of discovery.layers) {
    const source = formatLayerSource(layer);
    const text = readConfigFile(layer);
    const parsed = parseYamlConfig(text, source);
    const normalized = normalizeLayer(parsed, layer, home);
    if (isProjectControlledLayer(layer.layer) && !trustProject) {
      stripUntrustedLayerFields(normalized, warnings, ignoredProjectFields);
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
    sources,
    warnings,
  });
}

/**
 * 未信任仓库内配置层（project / local）时移除会改变密钥去向、网络去向或系统提示词的字段：
 * 模型 baseUrl / apiKeyEnv 与 agent.system（含 profile 内覆盖），并记录告警与忽略字段用于错误提示。
 */
function stripUntrustedLayerFields(
  config: NormalizedConfig,
  warnings: ConfigWarning[],
  ignoredFields: Set<string>,
): void {
  stripUntrustedModels(config, warnings, ignoredFields);
  if (config.agent !== undefined) {
    stripUntrustedAgentSystem(config.agent, 'agent.system', warnings, ignoredFields);
    if (Object.keys(config.agent).length === 0) {
      delete config.agent;
    }
  }
  if (config.profiles === undefined) {
    return;
  }
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (profile.agent === undefined) {
      continue;
    }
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
    for (const field of ['baseUrl', 'apiKeyEnv'] as const) {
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

/** 生成脱敏后的配置副本，用于日志或错误展示，避免明文密钥泄漏。 */
export function redactConfig(config: ResolvedConfig): ResolvedConfig {
  const clone = structuredClone(config);
  clone.model = { ...clone.model, apiKey: '***' };
  return clone;
}
