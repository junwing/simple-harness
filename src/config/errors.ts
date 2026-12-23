import { HarnessError } from '../errors.ts';
import type { ConfigLayer, ConfigLayerName } from './types.ts';

export type ConfigErrorCode =
  | 'CONFIG_NOT_FOUND'
  | 'CONFIG_READ_ERROR'
  | 'CONFIG_PARSE_ERROR'
  | 'CONFIG_VALIDATION_ERROR'
  | 'CONFIG_UNKNOWN_KEY'
  | 'CONFIG_VERSION_UNSUPPORTED'
  | 'CONFIG_PROFILE_NOT_FOUND'
  | 'CONFIG_MODEL_NOT_FOUND'
  | 'CONFIG_MODEL_MISSING'
  | 'CONFIG_SECRET_IN_PROJECT'
  | 'CONFIG_SECRET_MISSING'
  | 'CONFIG_FEATURE_NOT_ENABLED';

export interface ConfigErrorOptions {
  code: ConfigErrorCode;
  cause?: unknown;
  /** 来源描述，例如「项目级配置 /path/.harness/config.yaml」。 */
  source?: string;
  /** 配置字段路径，例如 `agent.maxSteps`。 */
  fieldPath?: string;
  line?: number;
  column?: number;
}

/** 配置读取、解析、校验与解析引用过程中的预期错误。 */
export class ConfigError extends HarnessError {
  readonly source?: string;
  readonly fieldPath?: string;
  readonly line?: number;
  readonly column?: number;

  constructor(message: string, options: ConfigErrorOptions) {
    super(formatMessage(message, options), { code: options.code, cause: options.cause });
    this.name = 'ConfigError';
    this.source = options.source;
    this.fieldPath = options.fieldPath;
    this.line = options.line;
    this.column = options.column;
  }
}

function formatMessage(message: string, options: ConfigErrorOptions): string {
  const details: string[] = [];
  if (options.source !== undefined) {
    details.push(options.source);
  }
  if (options.fieldPath !== undefined) {
    details.push(`字段 ${options.fieldPath}`);
  }
  if (options.line !== undefined) {
    const position =
      options.column === undefined ? `第 ${options.line} 行` : `第 ${options.line} 行第 ${options.column} 列`;
    details.push(position);
  }
  return details.length === 0 ? message : `${message}（${details.join('，')}）`;
}

const LAYER_LABELS: Record<ConfigLayerName, string> = {
  user: '用户级配置',
  project: '项目级配置',
  local: '本地覆盖配置',
  explicit: '指定配置',
};

/** 生成用于错误与来源记录的稳定描述。 */
export function formatLayerSource(layer: Pick<ConfigLayer, 'layer' | 'filePath'>): string {
  return `${LAYER_LABELS[layer.layer]} ${layer.filePath}`;
}
