import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type ExpectedMemoryPathResult =
  | { kind: 'ok'; realDir: string }
  | { kind: 'missing'; realPrefix: string; tail: string[] }
  | { kind: 'bad'; reason: 'link' | 'fs' };

export interface MemoryPathCase {
  name: string;
  /** 在临时根目录内布置目录布局，返回待检测路径与期望的三态结果。 */
  setup(root: string): { target: string; expected: ExpectedMemoryPathResult };
}

/**
 * 配置层 inspectMemoryPath 与 store 层 inspectMemoryDir 共用的目录布局用例，
 * 保证两层独立实现的判定口径一致（ok / missing / 坏链接 / 非目录）。
 */
export function memoryPathCases(): MemoryPathCase[] {
  return [
    {
      name: 'ok: 已存在目录',
      setup(root) {
        const dir = path.join(root, 'case-ok', 'memory');
        mkdirSync(dir, { recursive: true });
        return { target: dir, expected: { kind: 'ok', realDir: realpathSync(dir) } };
      },
    },
    {
      name: 'ok: 符号链接指向目录',
      setup(root) {
        const realDir = path.join(root, 'case-link-dir', 'real', 'memory');
        mkdirSync(realDir, { recursive: true });
        const link = path.join(root, 'case-link-dir', 'link');
        symlinkSync(realDir, link);
        return { target: link, expected: { kind: 'ok', realDir: realpathSync(realDir) } };
      },
    },
    {
      name: 'ok: 符号链接指向项目外部目录（由上层围栏拦截）',
      setup(root) {
        const outside = path.join(root, 'outside');
        mkdirSync(outside, { recursive: true });
        const caseDir = path.join(root, 'case-link-outside');
        mkdirSync(path.join(caseDir, 'project'), { recursive: true });
        const link = path.join(caseDir, 'project', 'memory');
        symlinkSync(outside, link);
        return { target: link, expected: { kind: 'ok', realDir: realpathSync(outside) } };
      },
    },
    {
      name: 'missing: 默认路径（项目根存在，.harness/memory 不存在）',
      setup(root) {
        const project = path.join(root, 'case-missing', 'project');
        mkdirSync(project, { recursive: true });
        return {
          target: path.join(project, '.harness', 'memory'),
          expected: {
            kind: 'missing',
            realPrefix: realpathSync(project),
            tail: ['.harness', 'memory'],
          },
        };
      },
    },
    {
      name: 'missing: 目标目录不存在但父目录存在',
      setup(root) {
        const parent = path.join(root, 'case-missing-deep', 'a');
        mkdirSync(parent, { recursive: true });
        return {
          target: path.join(parent, '.harness', 'memory'),
          expected: {
            kind: 'missing',
            realPrefix: realpathSync(parent),
            tail: ['.harness', 'memory'],
          },
        };
      },
    },
    {
      name: 'bad/link: 悬空符号链接',
      setup(root) {
        const caseDir = path.join(root, 'case-dangling');
        mkdirSync(caseDir, { recursive: true });
        const link = path.join(caseDir, 'memory');
        symlinkSync(path.join(caseDir, 'does-not-exist'), link);
        return { target: link, expected: { kind: 'bad', reason: 'link' } };
      },
    },
    {
      name: 'bad/link: 父段为悬空符号链接（lstat 目标返回 ENOENT 也不可当作 missing）',
      setup(root) {
        const project = path.join(root, 'case-parent-dangling', 'project');
        mkdirSync(project, { recursive: true });
        symlinkSync(path.join(project, 'missing-target'), path.join(project, '.harness'));
        return {
          target: path.join(project, '.harness', 'memory'),
          expected: { kind: 'bad', reason: 'link' },
        };
      },
    },
    {
      name: 'bad/link: 循环符号链接',
      setup(root) {
        const caseDir = path.join(root, 'case-cycle');
        mkdirSync(caseDir, { recursive: true });
        symlinkSync(path.join(caseDir, 'loop-b'), path.join(caseDir, 'loop-a'));
        symlinkSync(path.join(caseDir, 'loop-a'), path.join(caseDir, 'loop-b'));
        return { target: path.join(caseDir, 'loop-a'), expected: { kind: 'bad', reason: 'link' } };
      },
    },
    {
      name: 'bad/link: 指向普通文件的符号链接',
      setup(root) {
        const caseDir = path.join(root, 'case-link-file');
        mkdirSync(caseDir, { recursive: true });
        const file = path.join(caseDir, 'file.txt');
        writeFileSync(file, 'hello', 'utf8');
        const link = path.join(caseDir, 'link');
        symlinkSync(file, link);
        return { target: link, expected: { kind: 'bad', reason: 'link' } };
      },
    },
    {
      name: 'bad/fs: 目标为普通文件',
      setup(root) {
        const caseDir = path.join(root, 'case-target-file');
        mkdirSync(caseDir, { recursive: true });
        const file = path.join(caseDir, 'memory');
        writeFileSync(file, 'hello', 'utf8');
        return { target: file, expected: { kind: 'bad', reason: 'fs' } };
      },
    },
    {
      name: 'bad/fs: 中间段为普通文件',
      setup(root) {
        const caseDir = path.join(root, 'case-intermediate-file');
        mkdirSync(caseDir, { recursive: true });
        const file = path.join(caseDir, 'block');
        writeFileSync(file, 'hello', 'utf8');
        return {
          target: path.join(file, 'memory'),
          expected: { kind: 'bad', reason: 'fs' },
        };
      },
    },
  ];
}
