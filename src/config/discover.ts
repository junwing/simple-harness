import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigError, formatLayerSource } from './errors.ts';
import type { ConfigLayer } from './types.ts';

export interface DiscoverConfigLayersOptions {
  /** 已解析为绝对路径的工作目录。 */
  cwd: string;
  /** 已解析为绝对路径的用户 home 目录。 */
  home: string;
  /** 显式指定的配置文件路径（已去除空白）；设置时跳过自动发现。 */
  configPath?: string;
  /** 是否执行配置文件发现，默认 true。 */
  discover?: boolean;
}

export interface DiscoveryResult {
  projectRoot: string;
  /** 按优先级从低到高排列的配置文件层。 */
  layers: ConfigLayer[];
}

/** 发现参与加载的配置文件层；即使不发现文件，也会计算 projectRoot 供默认值使用。 */
export function discoverConfigLayers(options: DiscoverConfigLayersOptions): DiscoveryResult {
  const projectRoot = findProjectRoot(options.cwd);
  if (options.discover === false) {
    return { projectRoot, layers: [] };
  }

  if (options.configPath !== undefined) {
    const filePath = path.resolve(options.cwd, options.configPath);
    if (!existsSync(filePath)) {
      throw new ConfigError('未找到指定的配置文件', {
        code: 'CONFIG_NOT_FOUND',
        source: `指定配置文件 ${filePath}`,
      });
    }
    return {
      projectRoot,
      layers: [{ layer: 'explicit', filePath, root: options.cwd, allowLiteralSecret: false }],
    };
  }

  const layers: ConfigLayer[] = [];
  const candidates: ConfigLayer[] = [
    {
      layer: 'user',
      filePath: path.join(options.home, '.harness', 'config.yaml'),
      root: path.join(options.home, '.harness'),
      allowLiteralSecret: true,
    },
    {
      layer: 'project',
      filePath: path.join(projectRoot, '.harness', 'config.yaml'),
      root: projectRoot,
      allowLiteralSecret: false,
    },
    {
      layer: 'local',
      filePath: path.join(projectRoot, '.harness', 'config.local.yaml'),
      root: projectRoot,
      allowLiteralSecret: true,
    },
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate.filePath)) {
      layers.push(candidate);
    }
  }
  return { projectRoot, layers };
}

/** 从 cwd 向上查找最近的、包含 `.harness/config.yaml` 或 `.git` 的目录。 */
function findProjectRoot(cwd: string): string {
  let current = cwd;
  for (;;) {
    const hasConfig = existsSync(path.join(current, '.harness', 'config.yaml'));
    const hasGit = existsSync(path.join(current, '.git'));
    if (hasConfig || hasGit) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return cwd;
    }
    current = parent;
  }
}

/** 读取单个配置层的文本；读取失败统一转为 ConfigError。 */
export function readConfigFile(layer: ConfigLayer): string {
  try {
    return readFileSync(layer.filePath, 'utf8');
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(`读取配置文件失败：${detail}`, {
      code: 'CONFIG_READ_ERROR',
      source: formatLayerSource(layer),
      cause,
    });
  }
}
