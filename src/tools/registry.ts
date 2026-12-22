import { HarnessError } from '../errors.ts';
import type { ToolDefinition, ToolSpec } from '../types.ts';

/** 工具注册表：按名称管理工具定义，并向模型暴露工具描述。 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  /** 注册工具；同名工具已存在时抛出 `HarnessError`。 */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new HarnessError(`Tool "${tool.name}" is already registered`, {
        code: 'TOOL_ALREADY_REGISTERED',
      });
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** 按插入顺序返回工具描述（不含 `execute`）。 */
  list(): ToolSpec[] {
    return [...this.tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }
}
