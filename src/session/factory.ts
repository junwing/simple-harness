import { HarnessError } from '../errors.ts';
import { FileSession } from './file.ts';
import { InMemorySession } from './memory.ts';
import type { SessionFactory, SessionFactoryOptions } from './types.ts';

/** 按配置创建会话工厂：memory 使用内存会话，file 使用 JSONL 文件会话。 */
export function createSessionFactory(options: SessionFactoryOptions): SessionFactory {
  if (options.storage === 'memory') {
    return {
      open: (openOptions) => new InMemorySession(openOptions?.id),
    };
  }
  const dir = options.dir;
  if (dir === undefined) {
    throw new HarnessError('file 会话存储缺少目录配置', { code: 'SESSION_DIR_MISSING' });
  }
  return {
    open: (openOptions) =>
      new FileSession({
        dir,
        meta: options.meta,
        ...(openOptions?.id !== undefined ? { id: openOptions.id } : {}),
        ...(options.warn !== undefined ? { warn: options.warn } : {}),
      }),
  };
}
