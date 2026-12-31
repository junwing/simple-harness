export interface MemoryCompactCase {
  name: string;
  record: unknown;
  expectedValid: boolean;
}

const BASE_UPSERT = {
  type: 'upsert',
  id: 'm_valid',
  kind: 'fact',
  title: '标题',
  content: '正文',
  tags: ['tag'],
  createdAt: '2026-12-30T08:00:00.000Z',
  updatedAt: '2026-12-30T08:00:00.000Z',
  source: { sessionId: 'sess-1' },
};

function upsert(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...BASE_UPSERT, ...overrides };
}

function withoutKey(key: keyof typeof BASE_UPSERT): Record<string, unknown> {
  const record: Record<string, unknown> = { ...BASE_UPSERT };
  delete record[key];
  return record;
}

/**
 * 压缩脚本 isValidRecord 与 store 回放 parseReplayRecord 共用的记录判定用例，
 * 保证两套独立实现的硬常量口径一致（含 tags 先去重再判数量）。
 */
export function memoryCompactCases(): MemoryCompactCase[] {
  return [
    { name: '合法 upsert', record: { ...BASE_UPSERT }, expectedValid: true },
    { name: '合法 delete（不校验 createdAt）', record: { type: 'delete', id: 'm_valid', updatedAt: '2026-12-30T08:00:00.000Z', source: { sessionId: '' } }, expectedValid: true },
    { name: 'delete 携带非法 createdAt 仍合法', record: { type: 'delete', id: 'm_valid', createdAt: 'bad', updatedAt: '2026-12-30T08:00:00.000Z', source: { sessionId: 's' } }, expectedValid: true },
    { name: 'title / content trim 后合法', record: upsert({ title: '  标题  ', content: '  正文\n第二行  ' }), expectedValid: true },
    { name: 'title 恰好 120 码点（emoji）', record: upsert({ title: '😀'.repeat(120) }), expectedValid: true },
    { name: '无 tags 字段视为空数组', record: withoutKey('tags'), expectedValid: true },
    { name: 'tags 重复项去重后合法', record: upsert({ tags: ['a', 'a', ' b ', 'b'] }), expectedValid: true },
    { name: 'tags 9 项但去重后 8 项合法', record: upsert({ tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'a'] }), expectedValid: true },
    { name: 'updatedAt 无毫秒的严格 ISO 合法', record: upsert({ updatedAt: '2026-12-30T08:00:00Z' }), expectedValid: true },
    { name: '记录不是对象', record: null, expectedValid: false },
    { name: '记录为数组', record: [], expectedValid: false },
    { name: '未知 type', record: upsert({ type: 'patch' }), expectedValid: false },
    { name: 'id 格式非法', record: upsert({ id: 'bad-id' }), expectedValid: false },
    { name: 'id 非字符串', record: upsert({ id: ['m_valid'] }), expectedValid: false },
    { name: 'updatedAt 不满足格式', record: upsert({ updatedAt: '2026-12-30 08:00:00' }), expectedValid: false },
    { name: 'updatedAt 日期越界', record: upsert({ updatedAt: '2026-13-01T00:00:00.000Z' }), expectedValid: false },
    { name: 'createdAt 不合法', record: upsert({ createdAt: 'bad' }), expectedValid: false },
    { name: 'source 缺失', record: withoutKey('source'), expectedValid: false },
    { name: 'source 为数组', record: upsert({ source: [] }), expectedValid: false },
    { name: 'source.sessionId 非字符串', record: upsert({ source: { sessionId: 1 } }), expectedValid: false },
    { name: 'kind 不在枚举内', record: upsert({ kind: 'note' }), expectedValid: false },
    { name: 'title 缺失', record: withoutKey('title'), expectedValid: false },
    { name: 'title 全空白', record: upsert({ title: '   ' }), expectedValid: false },
    { name: 'title 超过 120 码点', record: upsert({ title: '😀'.repeat(121) }), expectedValid: false },
    { name: 'content 缺失', record: withoutKey('content'), expectedValid: false },
    { name: 'content 全空白', record: upsert({ content: ' \n\t ' }), expectedValid: false },
    { name: 'tags 为 null', record: upsert({ tags: null }), expectedValid: false },
    { name: 'tags 非数组', record: upsert({ tags: 'tag' }), expectedValid: false },
    { name: 'tags 项非字符串', record: upsert({ tags: ['a', 1] }), expectedValid: false },
    { name: 'tags 项为空', record: upsert({ tags: ['a', '  '] }), expectedValid: false },
    { name: 'tags 项超过 32 码点', record: upsert({ tags: ['a'.repeat(33)] }), expectedValid: false },
    { name: 'tags 去重后超过 8 项', record: upsert({ tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }), expectedValid: false },
  ];
}
