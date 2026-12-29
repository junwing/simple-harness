import { parseYamlConfig } from '../config/parser.ts';

/** Skill 名称官方约束：小写字母 / 数字分段，连字符分隔，不允许首尾连字符或连续 `--`。 */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_COMPATIBILITY_LENGTH = 500;

const KNOWN_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

export interface SkillDiagnostic {
  code: string;
  message: string;
}

/** 通过官方规范校验的 Skill 元数据。 */
export interface SkillMetadata {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  /** `allowed-tools` 声明为空格分隔字符串，这里解析为列表仅用于展示。 */
  allowedTools?: string[];
  /** 原始 `allowed-tools` 字符串，便于原样展示。 */
  allowedToolsRaw?: string;
}

export interface ParsedSkillDocument {
  metadata: SkillMetadata;
  body: string;
  warnings: SkillDiagnostic[];
}

export type ParseSkillResult =
  | { ok: true; skill: ParsedSkillDocument; warnings: SkillDiagnostic[] }
  | { ok: false; errors: SkillDiagnostic[]; warnings: SkillDiagnostic[] };

/**
 * 纯函数解析 SKILL.md：按官方规范严格校验 frontmatter 与 `name` = 父目录名约束。
 * 不做任何 IO；frontmatter 解析到闭合 `---` 即停止，正文原样保留在 body。
 */
export function parseSkillMarkdown(content: string, directoryName: string): ParseSkillResult {
  const warnings: SkillDiagnostic[] = [];
  const errors: SkillDiagnostic[] = [];

  const split = splitFrontmatter(content);
  if (!split.ok) {
    return {
      ok: false,
      errors: [{ code: 'SKILL_FRONTMATTER_INVALID', message: split.message }],
      warnings,
    };
  }

  if (split.frontmatter.trim() === '') {
    return {
      ok: false,
      errors: [{ code: 'SKILL_FRONTMATTER_INVALID', message: 'frontmatter 不能为空' }],
      warnings,
    };
  }

  let rawMetadata: unknown;
  try {
    rawMetadata = parseYamlConfig(split.frontmatter, 'SKILL.md');
  } catch (cause) {
    return {
      ok: false,
      errors: [
        {
          code: 'SKILL_FRONTMATTER_INVALID',
          message: `frontmatter YAML 解析失败：${errorMessage(cause)}`,
        },
      ],
      warnings,
    };
  }
  if (!isRecord(rawMetadata)) {
    return {
      ok: false,
      errors: [{ code: 'SKILL_FRONTMATTER_INVALID', message: 'frontmatter 必须是对象' }],
      warnings,
    };
  }

  for (const key of Object.keys(rawMetadata)) {
    if (!KNOWN_FIELDS.has(key)) {
      warnings.push({
        code: 'SKILL_UNKNOWN_FIELD',
        message: `忽略规范外字段 "${key}"`,
      });
    }
  }

  const name = validateName(rawMetadata.name, directoryName, errors);
  const description = validateDescription(rawMetadata.description, errors);
  const license = validateOptionalString(rawMetadata.license, 'license', errors);
  const compatibility = validateCompatibility(rawMetadata.compatibility, errors);
  const metadata = validateMetadata(rawMetadata.metadata, errors);
  const allowedToolsRaw = validateAllowedTools(rawMetadata['allowed-tools'], errors);
  if (allowedToolsRaw !== undefined) {
    warnings.push({
      code: 'SKILL_ALLOWED_TOOLS_UNENFORCED',
      message: 'allowed-tools 为实验字段，当前仅解析展示，不做强制拦截',
    });
  }

  // name / description 为 undefined 时 validateName / validateDescription 必然已记录 error；
  // 显式判断用于让 TypeScript 收窄为 string。
  if (errors.length > 0 || name === undefined || description === undefined) {
    return { ok: false, errors, warnings };
  }

  const metadataValue: SkillMetadata = { name, description };
  if (license !== undefined) {
    metadataValue.license = license;
  }
  if (compatibility !== undefined) {
    metadataValue.compatibility = compatibility;
  }
  if (metadata !== undefined) {
    metadataValue.metadata = metadata;
  }
  if (allowedToolsRaw !== undefined) {
    metadataValue.allowedToolsRaw = allowedToolsRaw;
    metadataValue.allowedTools = allowedToolsRaw.split(/\s+/).filter((token) => token !== '');
  }
  return {
    ok: true,
    skill: { metadata: metadataValue, body: split.body.trim(), warnings },
    warnings,
  };
}

type FrontmatterSplit =
  | { ok: true; frontmatter: string; body: string }
  | { ok: false; message: string };

/** 仅切出开头的 `---` 块；frontmatter 读取到闭合分隔符即停止，正文不参与解析。 */
function splitFrontmatter(content: string): FrontmatterSplit {
  const normalized = content.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { ok: false, message: 'frontmatter 缺失：SKILL.md 必须以 --- 块开头' };
  }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === '---') {
      return {
        ok: true,
        frontmatter: lines.slice(1, index).join('\n'),
        body: lines.slice(index + 1).join('\n'),
      };
    }
  }
  return { ok: false, message: 'frontmatter 未闭合：缺少结束的 ---' };
}

function validateName(
  value: unknown,
  directoryName: string,
  errors: SkillDiagnostic[],
): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({
      code: 'SKILL_NAME_INVALID',
      message: 'frontmatter.name 缺失或不是非空字符串',
    });
    return undefined;
  }
  const name = value.trim();
  if (
    name.length > MAX_SKILL_NAME_LENGTH ||
    !SKILL_NAME_PATTERN.test(name)
  ) {
    errors.push({
      code: 'SKILL_NAME_INVALID',
      message: `Skill 名称不合法 "${name}"：仅允许 1-64 位小写字母、数字与单个连字符分隔，且不能以连字符开头或结尾`,
    });
    return undefined;
  }
  if (name !== directoryName) {
    errors.push({
      code: 'SKILL_NAME_DIR_MISMATCH',
      message: `Skill 名称 "${name}" 与父目录名 "${directoryName}" 不一致`,
    });
    return undefined;
  }
  return name;
}

function validateDescription(
  value: unknown,
  errors: SkillDiagnostic[],
): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: 'frontmatter.description 缺失或为空',
    });
    return undefined;
  }
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: `frontmatter.description 超过 ${MAX_DESCRIPTION_LENGTH} 字符上限`,
    });
    return undefined;
  }
  return description;
}

function validateOptionalString(
  value: unknown,
  field: string,
  errors: SkillDiagnostic[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: `frontmatter.${field} 必须是非空字符串`,
    });
    return undefined;
  }
  return value.trim();
}

function validateCompatibility(
  value: unknown,
  errors: SkillDiagnostic[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: 'frontmatter.compatibility 必须是非空字符串',
    });
    return undefined;
  }
  const compatibility = value.trim();
  if (compatibility.length > MAX_COMPATIBILITY_LENGTH) {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: `frontmatter.compatibility 超过 ${MAX_COMPATIBILITY_LENGTH} 字符上限`,
    });
    return undefined;
  }
  return compatibility;
}

function validateMetadata(
  value: unknown,
  errors: SkillDiagnostic[],
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: 'frontmatter.metadata 必须是字符串键值映射',
    });
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(value)) {
    if (typeof rawValue !== 'string') {
      errors.push({
        code: 'SKILL_FIELD_INVALID',
        message: `frontmatter.metadata.${key} 必须是字符串`,
      });
      return undefined;
    }
    result[key] = rawValue;
  }
  return result;
}

function validateAllowedTools(
  value: unknown,
  errors: SkillDiagnostic[],
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({
      code: 'SKILL_FIELD_INVALID',
      message: 'frontmatter.allowed-tools 必须是非空字符串（空格分隔工具名）',
    });
    return undefined;
  }
  return value.trim();
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
