import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ConfigError, formatLayerSource } from './errors.ts';
import type { ConfigLayer, ConfigLayerName } from './types.ts';

/**
 * 自动发现且位于 projectRoot 内的层（project 与 local）由仓库内容提供：
 * 本地覆盖文件同样可能被第三方仓库提交，未显式信任时需与项目层同等受闸门约束。
 */
export function isProjectControlledLayer(layer: ConfigLayerName | undefined): boolean {
  return layer === 'project' || layer === 'local';
}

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
  const userConfigPath = path.join(options.home, '.harness', 'config.yaml');
  const projectRoot = findProjectRoot(options.cwd, userConfigPath);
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
  const seenPaths = new Set<string>();
  const candidates: ConfigLayer[] = [
    {
      layer: 'user',
      filePath: userConfigPath,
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
    // 按真实路径去重：避免在 home 或其后代目录启动时把用户配置当作项目配置重复加载。
    const canonical = canonicalPath(candidate.filePath);
    if (!existsSync(candidate.filePath) || seenPaths.has(canonical)) {
      continue;
    }
    seenPaths.add(canonical);
    layers.push(candidate);
  }
  return { projectRoot, layers };
}

function canonicalPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/** 从 cwd 向上查找最近的、包含项目 `.harness/config.yaml` 或 `.git` 的目录（忽略用户级配置）。 */
function findProjectRoot(cwd: string, userConfigPath: string): string {
  const canonicalUserConfig = canonicalPath(userConfigPath);
  let current = cwd;
  for (;;) {
    const configPath = path.join(current, '.harness', 'config.yaml');
    const hasProjectConfig =
      existsSync(configPath) && canonicalPath(configPath) !== canonicalUserConfig;
    const hasGit = existsSync(path.join(current, '.git'));
    if (hasProjectConfig || hasGit) {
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
