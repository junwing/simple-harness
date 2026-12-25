/** 读取去除两侧空白后的非空环境变量值。 */
export function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function readExplicitConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  return readEnvValue(env, 'HARNESS_CONFIG');
}

/** 环境变量覆盖项；未设置或空白的项视为不存在。 */
export interface EnvOverrides {
  profile?: string;
  /** 覆盖最终所选模型的 baseUrl。 */
  baseUrl?: string;
  /** 覆盖最终所选模型的 model 字段（模型名，不是模型定义 id）。 */
  modelName?: string;
  /** 模型未声明 apiKey / apiKeyEnv 时的密钥兜底。 */
  apiKey?: string;
}

export function readEnvOverrides(env: NodeJS.ProcessEnv): EnvOverrides {
  const overrides: EnvOverrides = {};
  const profile = readEnvValue(env, 'HARNESS_PROFILE');
  const baseUrl = readEnvValue(env, 'HARNESS_BASE_URL');
  const modelName = readEnvValue(env, 'HARNESS_MODEL');
  const apiKey = readEnvValue(env, 'HARNESS_API_KEY');

  if (profile !== undefined) {
    overrides.profile = profile;
  }
  if (baseUrl !== undefined) {
    overrides.baseUrl = baseUrl;
  }
  if (modelName !== undefined) {
    overrides.modelName = modelName;
  }
  if (apiKey !== undefined) {
    overrides.apiKey = apiKey;
  }
  return overrides;
}
