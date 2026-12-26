export const MAX_LOG_FIELD_CHARS = 200;
export const MAX_ERROR_MESSAGE_CHARS = 300;

/**
 * 清洗写入日志与前端可控字段：转义控制字符（含 ANSI 序列的 ESC）并限制长度，
 * 避免伪造日志行或注入终端控制序列。
 */
export function sanitizeField(value: string, maxChars = MAX_LOG_FIELD_CHARS): string {
  let sanitized = '';
  let count = 0;
  for (const char of value) {
    if (count >= maxChars) {
      sanitized += '…';
      break;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f)) {
      sanitized += `\\u${codePoint.toString(16).padStart(4, '0')}`;
    } else {
      sanitized += char;
    }
    count += 1;
  }
  return sanitized;
}

/** 模型/运行错误摘要：去控制字符并截断到 300 字符，禁止暴露密钥与堆栈。 */
export function sanitizeErrorMessage(message: string): string {
  const singleLine = message.replace(/\s+/g, ' ').trim();
  return sanitizeField(singleLine, MAX_ERROR_MESSAGE_CHARS);
}
