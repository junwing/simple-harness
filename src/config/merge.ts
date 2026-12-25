import type { ConfigLayerName } from './types.ts';

export type ConfigMap = Record<string, unknown>;

/** 合并结果：普通数据 + 每个字段的来源描述与来源层（轻量 origin map）。 */
export interface MergeResult {
  value: ConfigMap;
  origins: Map<string, string>;
  originLayers: Map<string, ConfigLayerName>;
}

export function createMergeResult(): MergeResult {
  return { value: {}, origins: new Map(), originLayers: new Map() };
}

export function cloneMergeResult(result: MergeResult): MergeResult {
  return {
    value: structuredClone(result.value),
    origins: new Map(result.origins),
    originLayers: new Map(result.originLayers),
  };
}

/**
 * 把一层配置合并进目标结果：
 * 普通对象与命名映射均深合并，数组整体替换，未定义值忽略。
 */
export function mergeConfigMap(
  target: MergeResult,
  source: ConfigMap,
  origin: string,
  layer?: ConfigLayerName,
): void {
  mergeIntoValue(target.value, source, '', origin, target.origins, layer, target.originLayers);
}

/** 查询字段来源；字段本身无记录时逐级回退到父级路径。 */
export function lookupOrigin(origins: Map<string, string>, fieldPath: string): string | undefined {
  return lookupPath(origins, fieldPath);
}

/** 查询字段所属配置层；回退规则与 lookupOrigin 一致。 */
export function lookupOriginLayer(
  originLayers: Map<string, ConfigLayerName>,
  fieldPath: string,
): ConfigLayerName | undefined {
  return lookupPath(originLayers, fieldPath);
}

function lookupPath<T>(map: Map<string, T>, fieldPath: string): T | undefined {
  let current = fieldPath;
  while (current !== '') {
    const hit = map.get(current);
    if (hit !== undefined) {
      return hit;
    }
    const withoutIndex = current.replace(/\[\d+\]$/, '');
    if (withoutIndex !== current) {
      current = withoutIndex;
      continue;
    }
    const lastDot = current.lastIndexOf('.');
    if (lastDot === -1) {
      break;
    }
    current = current.slice(0, lastDot);
  }
  return undefined;
}

function mergeIntoValue(
  target: ConfigMap,
  source: ConfigMap,
  basePath: string,
  origin: string,
  origins: Map<string, string>,
  layer: ConfigLayerName | undefined,
  originLayers: Map<string, ConfigLayerName>,
): void {
  if (basePath !== '') {
    origins.set(basePath, origin);
    if (layer !== undefined) {
      originLayers.set(basePath, layer);
    }
  }
  for (const [key, incoming] of Object.entries(source)) {
    if (incoming === undefined || incoming === null) {
      continue;
    }
    const fieldPath = basePath === '' ? key : `${basePath}.${key}`;
    const existing = target[key];
    if (isConfigMap(existing) && isConfigMap(incoming)) {
      mergeIntoValue(existing, incoming, fieldPath, origin, origins, layer, originLayers);
      continue;
    }
    const cloned = structuredClone(incoming);
    target[key] = cloned;
    recordOrigins(cloned, fieldPath, origin, origins, layer, originLayers);
  }
}

function recordOrigins(
  value: unknown,
  fieldPath: string,
  origin: string,
  origins: Map<string, string>,
  layer: ConfigLayerName | undefined,
  originLayers: Map<string, ConfigLayerName>,
): void {
  origins.set(fieldPath, origin);
  if (layer !== undefined) {
    originLayers.set(fieldPath, layer);
  }
  if (isConfigMap(value)) {
    for (const [key, child] of Object.entries(value)) {
      recordOrigins(child, `${fieldPath}.${key}`, origin, origins, layer, originLayers);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      recordOrigins(child, `${fieldPath}[${index}]`, origin, origins, layer, originLayers);
    }
  }
}

export function isConfigMap(value: unknown): value is ConfigMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
