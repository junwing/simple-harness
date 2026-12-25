import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseYamlConfig } from '../config/parser.ts';
import type { ResolvedSkillsConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import { isValidToolName } from '../tools/registry.ts';
import { validateSchema } from '../tools/schema.ts';
import type { JsonSchema, ToolContext, ToolDefinition } from '../types.ts';
import type {
  SkillContributions,
  SkillDefinition,
  SkillRegistryOptions,
} from './types.ts';

// Skill 名会进入工具名（skill__<name>__<tool>），收敛为 ASCII 以兼容模型侧函数名约束。
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

interface ParsedSkillFile {
  name: string;
  description?: string;
  prompt: string;
}

/**
 * 扫描 `skills.dirs` 下的 `<skill>/SKILL.md`，按 enabled / disabled 过滤，
 * 产出提示词片段与命名空间工具。
 */
export class SkillRegistry {
  private readonly warn: (message: string) => void;

  constructor(options: SkillRegistryOptions = {}) {
    this.warn =
      options.warn ??
      ((message) => {
        console.warn(`[skills] ${message}`);
      });
  }

  async load(config: ResolvedSkillsConfig): Promise<SkillContributions> {
    const warnings: string[] = [];
    const warn = (message: string): void => {
      warnings.push(message);
      this.warn(message);
    };
    const enabled = config.enabled ?? [];
    const disabled = new Set(config.disabled ?? []);
    const skills: SkillDefinition[] = [];
    const seenNames = new Map<string, string>();
    const untrustedDirs = new Set(config.untrustedDirs ?? []);

    for (const rootDir of config.dirs ?? []) {
      if (untrustedDirs.has(rootDir)) {
        warn(`未信任项目 Skills 目录，跳过加载（可通过 --trust-project 或 trustProject 信任）：${rootDir}`);
        continue;
      }
      for (const entryName of listSkillDirectories(rootDir, warn)) {
        const skillDir = path.join(rootDir, entryName);
        const skillFile = path.join(skillDir, 'SKILL.md');
        if (!existsSync(skillFile)) {
          continue;
        }
        let parsed: ParsedSkillFile;
        try {
          parsed = parseSkillFile(skillFile, entryName);
        } catch (cause) {
          warn(`加载 Skill 失败，已跳过：${skillFile}（${errorMessage(cause)}）`);
          continue;
        }
        if (disabled.has(parsed.name)) {
          continue;
        }
        if (enabled.length > 0 && !enabled.includes(parsed.name)) {
          continue;
        }
        const existing = seenNames.get(parsed.name);
        if (existing !== undefined) {
          throw new HarnessError(
            `Skill 名称 "${parsed.name}" 冲突：${existing} 与 ${skillFile}`,
            { code: 'SKILL_NAME_CONFLICT' },
          );
        }
        seenNames.set(parsed.name, skillFile);
        skills.push({
          name: parsed.name,
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          prompt: parsed.prompt,
          dir: skillDir,
        });
      }
    }

    const tools: ToolDefinition[] = [];
    for (const skill of skills) {
      tools.push(...(await loadSkillTools(skill, warn)));
    }
    return {
      skills,
      tools,
      systemPrompt: buildSystemPrompt(skills),
      warnings,
    };
  }
}

function listSkillDirectories(rootDir: string, warn: (message: string) => void): string[] {
  let entries: Dirent[];
  try {
    if (!statSync(rootDir).isDirectory()) {
      warn(`Skills 路径不是目录，已跳过：${rootDir}`);
      return [];
    }
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch (cause) {
    // 默认目录可能不存在，静默跳过；其他读取失败才告警。
    if (errorCode(cause) === 'ENOENT') {
      return [];
    }
    warn(`读取 Skills 目录失败，已跳过：${rootDir}（${errorMessage(cause)}）`);
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function parseSkillFile(skillFile: string, fallbackName: string): ParsedSkillFile {
  const text = readFileSync(skillFile, 'utf8');
  const { frontmatter, body } = splitFrontmatter(text);
  let metadata: Record<string, unknown> = {};
  if (frontmatter !== undefined && frontmatter.trim() !== '') {
    const parsed = parseYamlConfig(frontmatter, skillFile);
    if (!isRecord(parsed)) {
      throw new Error('frontmatter 必须是对象');
    }
    metadata = parsed;
  }

  let name = fallbackName;
  if (metadata.name !== undefined) {
    if (typeof metadata.name !== 'string' || metadata.name.trim() === '') {
      throw new Error('frontmatter.name 必须是非空字符串');
    }
    name = metadata.name.trim();
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`Skill 名称不合法：${name}`);
  }

  let description: string | undefined;
  if (metadata.description !== undefined) {
    if (typeof metadata.description !== 'string') {
      throw new Error('frontmatter.description 必须是字符串');
    }
    const trimmed = metadata.description.trim();
    if (trimmed !== '') {
      description = trimmed;
    }
  }
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    prompt: body.trim(),
  };
}

function splitFrontmatter(text: string): { frontmatter?: string; body: string } {
  const normalized = text.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { body: normalized };
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (endIndex === -1) {
    throw new Error('frontmatter 未闭合');
  }
  return {
    frontmatter: lines.slice(1, endIndex).join('\n'),
    body: lines.slice(endIndex + 1).join('\n'),
  };
}

async function loadSkillTools(
  skill: SkillDefinition,
  warn: (message: string) => void,
): Promise<ToolDefinition[]> {
  const toolsPath = path.join(skill.dir, 'tools.mjs');
  if (!existsSync(toolsPath)) {
    return [];
  }
  let module: Record<string, unknown>;
  try {
    module = (await import(pathToFileURL(toolsPath).href)) as unknown as Record<string, unknown>;
  } catch (cause) {
    warn(`加载 Skill 工具失败，已跳过：${toolsPath}（${errorMessage(cause)}）`);
    return [];
  }
  const exported = module.tools ?? module.default;
  if (!Array.isArray(exported)) {
    warn(`Skill 工具模块必须导出数组（tools 或 default）：${toolsPath}`);
    return [];
  }
  const tools: ToolDefinition[] = [];
  const names = new Set<string>();
  for (const [index, rawTool] of exported.entries()) {
    const tool = adaptSkillTool(skill, rawTool, toolsPath, index, warn);
    if (tool === undefined) {
      continue;
    }
    if (names.has(tool.name)) {
      throw new HarnessError(`Skill "${skill.name}" 中工具名 "${tool.name}" 重复`, {
        code: 'SKILL_TOOL_CONFLICT',
      });
    }
    names.add(tool.name);
    tools.push(tool);
  }
  return tools;
}

function adaptSkillTool(
  skill: SkillDefinition,
  rawTool: unknown,
  toolsPath: string,
  index: number,
  warn: (message: string) => void,
): ToolDefinition | undefined {
  if (!isRecord(rawTool)) {
    warn(`Skill 工具第 ${index + 1} 项无效，已跳过：${toolsPath}`);
    return undefined;
  }
  if (typeof rawTool.name !== 'string' || !TOOL_NAME_PATTERN.test(rawTool.name)) {
    warn(`Skill 工具名无效（第 ${index + 1} 项），已跳过：${toolsPath}`);
    return undefined;
  }
  if (typeof rawTool.execute !== 'function') {
    warn(`Skill 工具 "${rawTool.name}" 缺少 execute 函数，已跳过：${toolsPath}`);
    return undefined;
  }
  if (rawTool.inputSchema !== undefined && !isRecord(rawTool.inputSchema)) {
    warn(`Skill 工具 "${rawTool.name}" 的 inputSchema 必须是对象，已跳过：${toolsPath}`);
    return undefined;
  }
  const inputSchema = (rawTool.inputSchema ?? { type: 'object' }) as JsonSchema;
  const schemaErrors = validateSchema(inputSchema);
  if (schemaErrors.length > 0) {
    warn(
      `Skill 工具 "${rawTool.name}" 的 inputSchema 无效（${schemaErrors[0]}），已跳过：${toolsPath}`,
    );
    return undefined;
  }
  const execute = rawTool.execute as (
    input: unknown,
    context: ToolContext,
  ) => Promise<unknown> | unknown;
  const fullName = `skill__${skill.name}__${rawTool.name}`;
  if (!isValidToolName(fullName)) {
    warn(
      `Skill 工具名 "${fullName}" 不符合模型要求（仅允许 1-64 位字母、数字、下划线与连字符），已跳过：${toolsPath}`,
    );
    return undefined;
  }
  return {
    name: fullName,
    description: typeof rawTool.description === 'string' ? rawTool.description : '',
    inputSchema,
    execute: (input, context) => execute.call(rawTool, input, context),
  };
}

function buildSystemPrompt(skills: SkillDefinition[]): string {
  return skills
    .map((skill) => {
      const lines = [`## ${skill.name}`];
      if (skill.description !== undefined) {
        lines.push(skill.description);
      }
      if (skill.prompt !== '') {
        lines.push('', skill.prompt);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
