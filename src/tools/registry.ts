import { HarnessError } from '../errors.ts';
import { validateSchema } from './schema.ts';
import type { ToolDefinition, ToolSpec } from '../types.ts';

/** 模型侧函数名约束：1-64 位 ASCII 字母、数字、下划线与连字符。 */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 判断工具名是否满足模型侧函数名约束。 */
export function isValidToolName(name: string): boolean {
  return TOOL_NAME_PATTERN.test(name);
}

/** 工具注册表：按名称管理工具定义，并向模型暴露工具描述。 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  /** 注册工具；名称、schema 不合法或同名工具已存在时抛出 `HarnessError`。 */
  register(tool: ToolDefinition): void {
    if (!isValidToolName(tool.name)) {
      throw new HarnessError(
        `Tool "${tool.name}" has an invalid name (expected ^[a-zA-Z0-9_-]{1,64}$)`,
        { code: 'TOOL_NAME_INVALID' },
      );
    }
    if (this.tools.has(tool.name)) {
      throw new HarnessError(`Tool "${tool.name}" is already registered`, {
        code: 'TOOL_ALREADY_REGISTERED',
      });
    }
    const schemaErrors = validateSchema(tool.inputSchema);
    if (schemaErrors.length > 0) {
      throw new HarnessError(
        `Tool "${tool.name}" has an invalid inputSchema: ${schemaErrors.join('; ')}`,
        { code: 'TOOL_SCHEMA_INVALID' },
      );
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
