export type ConfigMap = Record<string, unknown>;

/** 合并结果：普通数据 + 每个字段的来源描述（轻量 origin map）。 */
export interface MergeResult {
  value: ConfigMap;
  origins: Map<string, string>;
}

export function createMergeResult(): MergeResult {
  return { value: {}, origins: new Map() };
}

export function cloneMergeResult(result: MergeResult): MergeResult {
  return { value: structuredClone(result.value), origins: new Map(result.origins) };
}

/**
 * 把一层配置合并进目标结果：
 * 普通对象与命名映射均深合并，数组整体替换，未定义值忽略。
 */
export function mergeConfigMap(target: MergeResult, source: ConfigMap, origin: string): void {
  mergeIntoValue(target.value, source, '', origin, target.origins);
}

/** 查询字段来源；字段本身无记录时逐级回退到父级路径。 */
export function lookupOrigin(origins: Map<string, string>, fieldPath: string): string | undefined {
  let current = fieldPath;
  while (current !== '') {
    const hit = origins.get(current);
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
): void {
  if (basePath !== '') {
    origins.set(basePath, origin);
  }
  for (const [key, incoming] of Object.entries(source)) {
    if (incoming === undefined || incoming === null) {
      continue;
    }
    const fieldPath = basePath === '' ? key : `${basePath}.${key}`;
    const existing = target[key];
    if (isConfigMap(existing) && isConfigMap(incoming)) {
      mergeIntoValue(existing, incoming, fieldPath, origin, origins);
      continue;
    }
    const cloned = structuredClone(incoming);
    target[key] = cloned;
    recordOrigins(cloned, fieldPath, origin, origins);
  }
}

function recordOrigins(
  value: unknown,
  fieldPath: string,
  origin: string,
  origins: Map<string, string>,
): void {
  origins.set(fieldPath, origin);
  if (isConfigMap(value)) {
    for (const [key, child] of Object.entries(value)) {
      recordOrigins(child, `${fieldPath}.${key}`, origin, origins);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      recordOrigins(child, `${fieldPath}[${index}]`, origin, origins);
    }
  }
}

export function isConfigMap(value: unknown): value is ConfigMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
