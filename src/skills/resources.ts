import type { Dirent } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

/** 官方约定的资源目录；根目录下的直接子项会单独列出。 */
const CONVENTION_DIRS = ['scripts', 'references', 'assets'] as const;
const BINARY_CHECK_CHUNK_BYTES = 64 * 1024;
/**
 * 资源清单的 NUL 扫描上限：超过该大小的文件跳过全量扫描并标记为 unscanned（按二进制对待），
 * 避免每次 skill__use 都为超大素材付出 O(字节数) 的 IO（该尺寸也远超可配置的单文件读取上限）。
 */
const MAX_BINARY_SCAN_BYTES = 8 * 1024 * 1024;

export interface SkillResourceEntry {
  /** 相对 Skill 根目录的 POSIX 风格路径。 */
  path: string;
  type: 'file' | 'directory';
  bytes?: number;
  /** true 表示含 NUL；false 表示已扫描为文本；'unscanned' 表示文件过大跳过扫描，按二进制对待。 */
  binary?: boolean | 'unscanned';
}

/** 列出 Skill 根目录直接子项与约定目录下的直接文件，按路径排序稳定输出。 */
export async function listSkillResources(skillDir: string): Promise<SkillResourceEntry[]> {
  const entries: SkillResourceEntry[] = [];
  const rootEntries = await readDirectoryEntries(skillDir);
  for (const entry of rootEntries) {
    if (entry.name === 'SKILL.md') {
      continue;
    }
    const absolute = path.join(skillDir, entry.name);
    const info = await safeStatInside(skillDir, absolute);
    if (info === undefined) {
      continue;
    }
    if (info.isDirectory()) {
      entries.push({ path: entry.name, type: 'directory' });
      continue;
    }
    if (info.isFile()) {
      entries.push(
        await describeFile(skillDir, entry.name, absolute, info.size),
      );
    }
  }

  for (const dirName of CONVENTION_DIRS) {
    const dirAbsolute = path.join(skillDir, dirName);
    const dirInfo = await safeStatInside(skillDir, dirAbsolute);
    if (dirInfo === undefined || !dirInfo.isDirectory()) {
      continue;
    }
    for (const entry of await readDirectoryEntries(dirAbsolute)) {
      const absolute = path.join(dirAbsolute, entry.name);
      const info = await safeStatInside(skillDir, absolute);
      if (info === undefined || !info.isFile()) {
        continue;
      }
      const relativePath = `${dirName}/${entry.name}`;
      entries.push(await describeFile(skillDir, relativePath, absolute, info.size));
    }
  }

  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return entries;
}

async function describeFile(
  skillDir: string,
  relativePath: string,
  absolute: string,
  size: number,
): Promise<SkillResourceEntry> {
  return {
    path: relativePath,
    type: 'file',
    bytes: size,
    binary: size > MAX_BINARY_SCAN_BYTES ? 'unscanned' : await containsNulBytes(absolute),
  };
}

/** 仅返回真实路径仍落在 Skill 根目录内的 entry 信息，逃逸符号链接视为不存在。 */
async function safeStatInside(
  skillDir: string,
  absolute: string,
): Promise<{ isDirectory(): boolean; isFile(): boolean; size: number } | undefined> {
  let real: string;
  try {
    real = await realpath(absolute);
  } catch {
    // 不存在、坏链接或无法解析的真实路径都按不存在处理。
    return undefined;
  }
  if (!isInside(skillDir, real)) {
    return undefined;
  }
  try {
    return await stat(real);
  } catch {
    return undefined;
  }
}

async function readDirectoryEntries(dir: string): Promise<Dirent[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
  } catch {
    return [];
  }
}

/** 流式全量检查 NUL 字节，与 read_file / edit_file 的二进制判定口径一致。 */
export async function containsNulBytes(absolute: string): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(absolute, 'r');
  } catch {
    return false;
  }
  try {
    const buffer = Buffer.allocUnsafe(BINARY_CHECK_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, BINARY_CHECK_CHUNK_BYTES, null);
      if (bytesRead === 0) {
        return false;
      }
      if (buffer.subarray(0, bytesRead).includes(0)) {
        return true;
      }
    }
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
