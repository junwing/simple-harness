// 用法（记忆目录内，运行前务必停止所有 harness 进程）：node scripts/compact-memory.mjs entries.jsonl
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ID_PATTERN = /^m_[A-Za-z0-9-]{1,64}$/;
const KINDS = new Set(['preference', 'fact', 'decision', 'lesson']);
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_ID_CHARS = 66;
const MAX_TITLE_CHARS = 120;
const MAX_TAGS = 8;
const MAX_TAG_CHARS = 32;

const codePointLength = (text) => [...text].length;

export function isValidTimestamp(value) {
  return (
    typeof value === 'string' &&
    ISO_PATTERN.test(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

export function isValidSource(source) {
  return (
    source !== null &&
    typeof source === 'object' &&
    !Array.isArray(source) &&
    typeof source.sessionId === 'string'
  );
}

// 与 src/memory/store.ts 的 parseReplayRecord 同口径；由 test/fixtures/memory-compact-cases.ts 断言一致。
export function isValidRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  if (
    typeof record.id !== 'string' ||
    record.id.length > MAX_ID_CHARS ||
    !ID_PATTERN.test(record.id)
  ) {
    return false;
  }
  if (record.type !== 'upsert' && record.type !== 'delete') return false;
  if (!isValidTimestamp(record.updatedAt) || !isValidSource(record.source)) return false;
  if (record.type === 'delete') return true;
  if (!KINDS.has(record.kind)) return false;
  if (!isValidTimestamp(record.createdAt)) return false;
  if (typeof record.title !== 'string') return false;
  const title = record.title.trim();
  if (title === '' || codePointLength(title) > MAX_TITLE_CHARS) return false;
  if (typeof record.content !== 'string') return false;
  if (record.content.trim() === '') return false;
  if (record.tags !== undefined) {
    if (!Array.isArray(record.tags)) return false;
    const seen = new Set();
    const tags = [];
    for (const rawTag of record.tags) {
      if (typeof rawTag !== 'string') return false;
      const tag = rawTag.trim();
      if (tag === '' || codePointLength(tag) > MAX_TAG_CHARS) return false;
      if (!seen.has(tag)) {
        seen.add(tag);
        tags.push(tag);
      }
    }
    // 与写入 / 回放统一：先逐项校验并去重，再按去重后的数量判定上限。
    if (tags.length > MAX_TAGS) return false;
  }
  return true;
}

/** 纯文本压缩：每个 id 只保留最后一条合法事件，保留首次 createdAt，遇 delete 重置首次记录。 */
export function compactMemoryText(text) {
  const firstCreatedAt = new Map();
  const latest = new Map();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // 坏行丢弃
    }
    if (!isValidRecord(record)) continue;
    if (record.type === 'delete') {
      firstCreatedAt.delete(record.id);
      latest.set(record.id, record);
      continue;
    }
    if (!firstCreatedAt.has(record.id)) {
      firstCreatedAt.set(record.id, record.createdAt);
    }
    latest.set(record.id, record);
  }
  const lines = [];
  for (const [id, record] of latest) {
    if (record.type === 'upsert' && record.createdAt !== firstCreatedAt.get(id)) {
      record.createdAt = firstCreatedAt.get(id);
    }
    lines.push(JSON.stringify(record));
  }
  return `${lines.join('\n')}\n`;
}

export function compactMemoryFile(file) {
  const compacted = compactMemoryText(readFileSync(file, 'utf8'));
  writeFileSync(`${file}.tmp`, compacted, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  chmodSync(file, 0o600);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (file === undefined || file.trim() === '') {
    console.error('用法：node scripts/compact-memory.mjs <entries.jsonl>');
    process.exit(1);
  }
  compactMemoryFile(file);
}
