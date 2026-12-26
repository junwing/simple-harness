import type { MessageWire, ToolResultWire } from '@harness/web-contract';
import type { DisplayMessage, ToolCardState } from '../types.ts';

export function formatJson(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

/** 将服务端消息结构转换为界面展示模型，配对 tool_use 与 tool_result。 */
export function buildDisplayMessages(messages: MessageWire[]): DisplayMessage[] {
  const toolResults = new Map<string, ToolResultWire>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.set(block.toolUseId, {
          callId: block.toolUseId,
          content: block.content,
          isError: block.isError ?? false,
        });
      }
    }
  }
  const display: DisplayMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role === 'user') {
      const text = message.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('');
      if (text !== '') {
        display.push({ id: `history-${index}`, role: 'user', text, tools: [] });
      }
      return;
    }
    const text = message.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('');
    const tools: ToolCardState[] = [];
    for (const block of message.content) {
      if (block.type !== 'tool_use') {
        continue;
      }
      const result = toolResults.get(block.id);
      tools.push({
        call: { id: block.id, name: block.name, input: block.input },
        ...(result !== undefined ? { result } : {}),
        status: result === undefined ? 'done' : result.isError ? 'error' : 'done',
      });
    }
    if (text !== '' || tools.length > 0) {
      display.push({ id: `history-${index}`, role: 'assistant', text, tools });
    }
  });
  return display;
}
