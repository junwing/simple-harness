import type { ToolDefinition } from '../types.ts';
import type { SkillMetadata } from './parse.ts';

/** 扫描并解析得到的单个 Skill。 */
export interface SkillDefinition {
  name: string;
  /** 官方规范校验后的元数据（body 之外的全部展示信息）。 */
  metadata: SkillMetadata;
  /** SKILL.md 正文；通过 skill__use 按需返回，不进入 system prompt。 */
  body: string;
  /** Skill 所在目录（realpath 后的绝对路径）。 */
  dir: string;
}

/** SkillRegistry 加载后产出的贡献与告警。 */
export interface SkillContributions {
  skills: SkillDefinition[];
  /** 三个全局通用工具（至少加载 1 个 Skill 时注册）；不随 Skill 数量增长。 */
  tools: ToolDefinition[];
  /** 仅包含索引卡的提示词片段；没有启用 Skill 时为空字符串。 */
  systemPrompt: string;
  warnings: string[];
}

export interface SkillRegistryOptions {
  /** 扫描或加载失败时的告警输出；默认输出到 console.warn。 */
  warn?: (message: string) => void;
  /** 测试注入的环境变量来源（脚本环境变量与 shell 解析），默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}
