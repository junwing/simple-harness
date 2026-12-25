import { parseDocument } from 'yaml';
import { ConfigError } from './errors.ts';

/** 单个配置文件的大小上限，避免异常文件拖慢或阻塞加载。 */
const MAX_CONFIG_BYTES = 1024 * 1024;
/** 防止别名膨胀攻击的解析上限。 */
const MAX_ALIAS_COUNT = 100;

interface YamlIssue {
  message: string;
  linePos?: [{ line: number; col: number }] | [{ line: number; col: number }, { line: number; col: number }];
}

/**
 * 解析 YAML 文本为普通数据。
 * 这是唯一引用 `yaml` 依赖的模块，便于未来替换解析器。
 */
export function parseYamlConfig(text: string, source: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONFIG_BYTES) {
    throw new ConfigError('配置文件大小超过 1 MB 限制', { code: 'CONFIG_PARSE_ERROR', source });
  }

  const doc = parseDocument(text, {
    version: '1.2',
    schema: 'core',
    uniqueKeys: true,
    prettyErrors: true,
    merge: true,
  });

  // 未解析的自定义标签在 yaml 中属于警告，这里提升为致命错误。
  const unresolvedTag = doc.warnings.find((warning) => warning.code === 'TAG_RESOLVE_FAILED');
  const issue: YamlIssue | undefined = doc.errors[0] ?? unresolvedTag;
  if (issue !== undefined) {
    throw toParseError(issue, source);
  }

  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (cause) {
    throw new ConfigError('YAML 解析失败：无法转换为配置数据', {
      code: 'CONFIG_PARSE_ERROR',
      source,
      cause,
    });
  }
  return value ?? {};
}

function toParseError(issue: YamlIssue, source: string): ConfigError {
  const linePos = issue.linePos?.[0];
  const detail = issue.message
    .split('\n')[0]
    ?.replace(/\s+at line \d+, column \d+:?\s*$/, '')
    .trim();
  return new ConfigError(`YAML 解析失败：${detail ?? issue.message}`, {
    code: 'CONFIG_PARSE_ERROR',
    source,
    line: linePos?.line,
    column: linePos?.col,
  });
}
