import type { ToolDefinition } from '../types.ts';

/** 扫描得到的单个 Skill 元数据与提示词。 */
export interface SkillDefinition {
  name: string;
  description?: string;
  prompt: string;
  /** Skill 所在目录（绝对路径）。 */
  dir: string;
}

/** SkillRegistry 加载后产出的两类贡献与告警。 */
export interface SkillContributions {
  skills: SkillDefinition[];
  /** 已命名空间化、可直接注册到 ToolRegistry 的工具。 */
  tools: ToolDefinition[];
  /** 拼装进 agent.system 的提示词片段；没有启用 Skill 时为空字符串。 */
  systemPrompt: string;
  warnings: string[];
}

export interface SkillRegistryOptions {
  /** 扫描或加载失败时的告警输出；默认输出到 console.warn。 */
  warn?: (message: string) => void;
}
