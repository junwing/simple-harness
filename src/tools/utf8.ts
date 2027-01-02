/**
 * UTF-8 前缀截断纯函数：供 Agent 思考截断、CLI 回调缓存截断与工具结果预览共用。
 * 不依赖仓库内其他模块，避免工具层与上层模块形成反向依赖。
 */

/**
 * 返回不超过 `maxBytes` 字节、且不切断多字节字符的 UTF-8 前缀。
 * 截断点落在续字节上时向前回退到该字符起始字节，丢弃被切开的整个字符。
 */
export function sliceUtf8Prefix(buffer: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) {
    return buffer.subarray(0, 0);
  }
  if (buffer.length <= maxBytes) {
    return buffer.subarray(0, buffer.length);
  }
  let cut = maxBytes;
  // 被排除的第一个字节是续字节（10xxxxxx）时，说明字符跨过截断点，需回退到其起始字节。
  if ((buffer[cut]! & 0xc0) === 0x80) {
    while (cut > 0 && (buffer[cut]! & 0xc0) === 0x80) {
      cut -= 1;
    }
  }
  return buffer.subarray(0, cut);
}
