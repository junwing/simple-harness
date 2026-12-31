import { ConfigError } from './errors.ts';
import { cloneMergeResult, lookupOrigin, lookupOriginLayer, mergeConfigMap } from './merge.ts';
import type { ConfigMap, MergeResult } from './merge.ts';
import type { NormalizedConfig } from './types.ts';

export interface ApplyProfileOptions {
  /** CLI `--profile` 选择器。 */
  profileSelector?: string;
  /** `HARNESS_PROFILE` 环境变量。 */
  envProfile?: string;
}

export interface AppliedProfile {
  /** 叠加 profile 后的配置与来源信息。 */
  config: MergeResult;
  /** 实际应用的 profile 名称；未使用 profile 时为空。 */
  profile?: string;
  /** profile 中声明的模型定义 id。 */
  modelSelector?: string;
}

/**
 * 按 `CLI > HARNESS_PROFILE > defaultProfile > 字面量 default` 选择 profile，
 * 再把其中的 agent / session / skills / mcp 覆盖到基础配置上。
 */
export function applyProfile(base: MergeResult, options: ApplyProfileOptions): AppliedProfile {
  const data = base.value as unknown as NormalizedConfig;
  const profiles = data.profiles ?? {};
  const hasProfiles = Object.keys(profiles).length > 0;
  const selected =
    trimOrUndefined(options.profileSelector) ??
    trimOrUndefined(options.envProfile) ??
    data.defaultProfile;

  let name: string | undefined;
  if (selected !== undefined) {
    name = selected;
  } else if (hasProfiles) {
    name = 'default';
  }

  const profile = name === undefined ? undefined : profiles[name];
  if (profile === undefined) {
    if (name === undefined) {
      return { config: cloneMergeResult(base) };
    }
    const available = Object.keys(profiles);
    const detail = available.length === 0 ? '当前未定义任何 profile' : `可用：${available.join('、')}`;
    throw new ConfigError(`未找到指定的 profile "${name}"（${detail}）`, {
      code: 'CONFIG_PROFILE_NOT_FOUND',
      fieldPath: 'profiles',
      source: lookupOrigin(base.origins, 'profiles'),
    });
  }

  const overlay: ConfigMap = {};
  if (profile.agent !== undefined) {
    overlay.agent = profile.agent;
  }
  if (profile.session !== undefined) {
    overlay.session = profile.session;
  }
  if (profile.skills !== undefined) {
    overlay.skills = profile.skills;
  }
  if (profile.mcp !== undefined) {
    overlay.mcp = profile.mcp;
  }
  if (profile.memory !== undefined) {
    overlay.memory = profile.memory;
  }

  const result = cloneMergeResult(base);
  if (Object.keys(overlay).length > 0 && name !== undefined) {
    const profilePath = `profiles.${name}`;
    const profileOrigin = lookupOrigin(base.origins, profilePath) ?? '配置文件';
    const profileLayer = lookupOriginLayer(base.originLayers, profilePath);
    mergeConfigMap(result, overlay, `${profileOrigin}（profile "${name}"）`, profileLayer);
  }
  return {
    config: result,
    profile: name,
    ...(profile.model !== undefined ? { modelSelector: profile.model } : {}),
  };
}

function trimOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}
