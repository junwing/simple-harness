import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type { ResolvedSkillsConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import { decodeUtf8Prefix } from '../tools/builtin/text-read.ts';
import { createWorkspaceContext } from '../tools/builtin/workspace.ts';
import type { WorkspaceContext } from '../tools/builtin/workspace.ts';
import type { ToolDefinition } from '../types.ts';
import { parseSkillMarkdown } from './parse.ts';
import { createSkillTools } from './tools.ts';
import type {
  SkillContributions,
  SkillDefinition,
  SkillRegistryOptions,
} from './types.ts';

const INDEX_TITLE = '## Available skills';
const INDEX_FOOTER =
  'Call `skill__use` with a skill name to load its full instructions before using it.';
const INDEX_TRUNCATION_NOTE =
  '[skill index truncated: additional skills omitted due to skills.indexMaxBytes]';
/** 与 parseYamlConfig 的 1 MB 保护保持一致，避免异常大的 SKILL.md 占满内存。 */
const MAX_SKILL_FILE_BYTES = 1024 * 1024;

/**
 * 扫描 `skills.dirs` 下的 `<skill>/SKILL.md`，按官方规范严格解析与过滤，
 * 产出索引卡提示词与三个全局通用工具。
 */
export class SkillRegistry {
  private readonly warn: (message: string) => void;
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(options: SkillRegistryOptions = {}) {
    this.warn =
      options.warn ??
      ((message) => {
        console.warn(`[skills] ${message}`);
      });
    this.env = options.env;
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
    const contexts = new Map<string, WorkspaceContext>();
    const seenNames = new Map<string, string>();
    const untrustedDirs = new Set(config.untrustedDirs ?? []);
    const pending: Array<{
      name: string;
      metadata: SkillDefinition['metadata'];
      body: string;
      skillDir: string;
    }> = [];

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
        if (existsSync(path.join(skillDir, 'tools.mjs'))) {
          warn(
            `[SKILL_LEGACY_MODULE_IGNORED] 检测到 tools.mjs，本版本不再加载主进程模块，已忽略；如需执行能力请使用官方 scripts/ 或通过 MCP 服务接入：${path.join(skillDir, 'tools.mjs')}`,
          );
        }
        let text: string;
        try {
          // 与 skill__read_file 口径一致：SKILL.md 经符号链接逃逸出 Skill 目录时不读取。
          const realSkillDir = realpathSync(skillDir);
          const realSkillFile = realpathSync(skillFile);
          if (!isInsideDirectory(realSkillDir, realSkillFile)) {
            warn(`[SKILL_PATH_ESCAPE] SKILL.md 指向 Skill 目录之外，已跳过：${skillFile}`);
            continue;
          }
          // SKILL.md 需要完整读入以保留正文给 skill__use；在同一 fd 上完成类型 / 大小判定与读取，避免 stat→read TOCTOU。
          const fd = openSync(realSkillFile, 'r');
          try {
            const info = fstatSync(fd);
            if (!info.isFile()) {
              warn(`[SKILL_FRONTMATTER_INVALID] ${skillFile} 不是常规文件，已跳过`);
              continue;
            }
            if (info.size > MAX_SKILL_FILE_BYTES) {
              warn(
                `[SKILL_FRONTMATTER_INVALID] ${skillFile} 超过 ${MAX_SKILL_FILE_BYTES} 字节上限，已跳过`,
              );
              continue;
            }
            text = readFileSync(fd, 'utf8');
          } finally {
            closeSync(fd);
          }
        } catch (cause) {
          warn(
            `[SKILL_FRONTMATTER_INVALID] 无法读取 ${skillFile}，已跳过（${errorMessage(cause)}）`,
          );
          continue;
        }
        const parsed = parseSkillMarkdown(text, entryName);
        for (const diagnostic of parsed.warnings) {
          warn(`[${diagnostic.code}] ${diagnostic.message}（${skillFile}）`);
        }
        if (!parsed.ok) {
          for (const diagnostic of parsed.errors) {
            warn(`[${diagnostic.code}] ${diagnostic.message}（${skillFile}）`);
          }
          continue;
        }
        const name = parsed.skill.metadata.name;
        if (disabled.has(name)) {
          continue;
        }
        if (enabled.length > 0 && !enabled.includes(name)) {
          continue;
        }
        const existing = seenNames.get(name);
        if (existing !== undefined) {
          throw new HarnessError(
            `Skill 名称 "${name}" 冲突：${existing} 与 ${skillFile}`,
            { code: 'SKILL_NAME_CONFLICT' },
          );
        }
        seenNames.set(name, skillFile);
        pending.push({
          name,
          metadata: parsed.skill.metadata,
          body: parsed.skill.body,
          skillDir,
        });
      }
    }

    // 各 Skill 的工作区上下文互相独立，并发解析后再按原顺序写入结果；
    // 单个目录初始化失败只告警并跳过该 Skill，不阻断其余加载。
    const resolved = (
      await Promise.all(
        pending.map(async (item) => {
          try {
            return { item, workspace: await createWorkspaceContext(item.skillDir) };
          } catch (cause) {
            warn(
              `[SKILL_WORKSPACE_INVALID] ${item.skillDir} 工作区初始化失败，已跳过（${errorMessage(cause)}）`,
            );
            return undefined;
          }
        }),
      )
    ).filter((entry) => entry !== undefined);
    for (const { item, workspace } of resolved) {
      contexts.set(item.name, workspace);
      skills.push({
        name: item.name,
        metadata: item.metadata,
        body: item.body,
        dir: workspace.root,
      });
    }

    const tools: ToolDefinition[] =
      skills.length === 0
        ? []
        : createSkillTools({
            skills: new Map(skills.map((skill) => [skill.name, skill])),
            contexts,
            scripts: config.scripts,
            files: config.files,
            ...(this.env !== undefined ? { env: this.env } : {}),
          });
    return {
      skills,
      tools,
      systemPrompt: buildSystemPrompt(skills, config.indexMaxBytes, warn),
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
  const directories: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      directories.push(entry.name);
      continue;
    }
    // 只接受真实目录；指向目录的符号链接明确告警，避免「Skill 没加载」无从排查。
    if (entry.isSymbolicLink()) {
      const absolute = path.join(rootDir, entry.name);
      if (pointsToDirectory(absolute)) {
        warn(`[SKILL_SYMLINK_SKIPPED] 符号链接 Skill 目录不受支持，已跳过：${absolute}`);
      }
    }
  }
  return directories.sort();
}

function pointsToDirectory(absolute: string): boolean {
  try {
    return statSync(absolute).isDirectory();
  } catch {
    // 坏链接或目标不可访问时按普通文件忽略，不额外告警。
    return false;
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** 只输出按名称排序的索引卡（name + description），正文通过 skill__use 按需获取。 */
function buildSystemPrompt(
  skills: SkillDefinition[],
  indexMaxBytes: number,
  warn: (message: string) => void,
): string {
  if (skills.length === 0) {
    return '';
  }
  const sorted = [...skills].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const entries = sorted.map(
    (skill) => `- ${skill.name}: ${skill.metadata.description}`,
  );
  const prefix = `${INDEX_TITLE}\n\n`;
  const footer = `\n\n${INDEX_FOOTER}`;
  const kept: string[] = [];
  let truncated = false;

  for (const entry of entries) {
    const candidate = `${prefix}${[...kept, entry].join('\n')}${footer}`;
    if (Buffer.byteLength(candidate, 'utf8') <= indexMaxBytes) {
      kept.push(entry);
    } else {
      truncated = true;
      break;
    }
  }

  let suffix = footer;
  if (truncated) {
    suffix = `\n${INDEX_TRUNCATION_NOTE}${footer}`;
    while (
      kept.length > 0 &&
      Buffer.byteLength(`${prefix}${kept.join('\n')}${suffix}`, 'utf8') > indexMaxBytes
    ) {
      kept.pop();
    }
  }
  let prompt =
    kept.length === 0
      ? `${prefix.trimEnd()}${suffix}`
      : `${prefix}${kept.join('\n')}${suffix}`;
  if (Buffer.byteLength(prompt, 'utf8') > indexMaxBytes) {
    // 极端情况下预算小于标题与截断说明本身，按字节安全前缀尽量保留说明。
    prompt = decodeUtf8Prefix(Buffer.from(prompt, 'utf8'), indexMaxBytes);
  }
  if (truncated) {
    warn(
      `[SKILL_INDEX_TRUNCATED] Skill 索引卡超过 skills.indexMaxBytes=${indexMaxBytes}，已按名称排序截断`,
    );
  }
  return prompt;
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
