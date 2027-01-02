import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  offloadToolResult,
  resetDamagedPathsForTest,
} from '../../src/tools/result-store.ts';

function createProject(t: TestContext): { root: string; dir: string } {
  resetDamagedPathsForTest();
  const root = mkdtempSync(path.join(tmpdir(), 'harness-result-store-test-'));
  t.after(() => {
    resetDamagedPathsForTest();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir: path.join(root, '.harness', 'results') };
}

function sha256(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

test('阈值边界：0 关闭、小于等于阈值不外置、大于阈值外置并写入文件', (t) => {
  const { root, dir } = createProject(t);
  const content = 'x'.repeat(64);

  const disabled = offloadToolResult(content, {
    dir,
    thresholdBytes: 0,
    previewBytes: 16,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  assert.deepEqual(disabled, { content, offloaded: false });

  const below = offloadToolResult(content, {
    dir,
    thresholdBytes: 100,
    previewBytes: 16,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  assert.deepEqual(below, { content, offloaded: false });

  const equal = offloadToolResult(content, {
    dir,
    thresholdBytes: 64,
    previewBytes: 16,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  assert.deepEqual(equal, { content, offloaded: false });

  const warnings: string[] = [];
  const offloaded = offloadToolResult(content, {
    dir,
    thresholdBytes: 32,
    previewBytes: 16,
    projectRoot: root,
    warn: (message) => warnings.push(message),
  });
  assert.equal(offloaded.offloaded, true);
  assert.equal(offloaded.bytes, 64);
  const expectedPath = path.join(realpathSync(root), '.harness', 'results', `${sha256(content)}.txt`);
  assert.equal(offloaded.filePath, expectedPath);
  assert.equal(readFileSync(expectedPath, 'utf8'), content);
  assert.deepEqual(warnings, []);
  assert.equal(
    offloaded.content,
    [
      '[tool result stored: 64 bytes]',
      `file: ${expectedPath}`,
      'preview (first 16 bytes):',
      'x'.repeat(16),
      '[omitted 48 bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]',
    ].join('\n'),
  );
  assert.equal(statSync(expectedPath).mode & 0o777, 0o600);
});

test('预览按换行对齐并在多字节边界安全截断，stub 字节数使用实际预览长度', (t) => {
  const { root, dir } = createProject(t);
  // 前 10 字节为 "abcdef\nghi"，最后一个换行位于索引 6（≥ 10/2），应截到 "abcdef"（6 字节）
  const content = 'abcdef\nghijklmnop';
  const aligned = offloadToolResult(content, {
    dir,
    thresholdBytes: 4,
    previewBytes: 10,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  const bytes = Buffer.byteLength(content, 'utf8');
  assert.equal(aligned.offloaded, true);
  assert.match(aligned.content, /\npreview \(first 6 bytes\):\nabcdef\n/);
  assert.match(
    aligned.content,
    new RegExp(`\\[omitted ${bytes - 6} bytes; inspect the file with run_shell`),
  );

  // 换行位置不足一半时不做对齐
  const noAlign = offloadToolResult('abc\ndefghijklmnop', {
    dir,
    thresholdBytes: 4,
    previewBytes: 10,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  assert.match(noAlign.content, /\npreview \(first 10 bytes\):\nabc\ndefghi\n/);

  // 多字节字符被截断点时丢弃整个字符，不产生 U+FFFD
  const multibyte = 'a中😀b';
  const cut = offloadToolResult(multibyte, {
    dir,
    thresholdBytes: 2,
    previewBytes: 3,
    projectRoot: root,
    warn: () => assert.fail('不应告警'),
  });
  const previewLine = cut.content.split('\n')[2];
  assert.equal(previewLine, 'preview (first 1 bytes):');
  assert.equal(cut.content.includes('\uFFFD'), false);
});

test('内容寻址幂等：相同内容重复外置复用同一文件且不重复写盘', (t) => {
  const { root, dir } = createProject(t);
  const content = 'y'.repeat(128);
  const options = { dir, thresholdBytes: 32, previewBytes: 16, projectRoot: root };
  const first = offloadToolResult(content, options);
  const statsBefore = lstatSync(first.filePath as string);
  const second = offloadToolResult(content, options);
  assert.equal(second.offloaded, true);
  assert.equal(second.filePath, first.filePath);
  assert.equal(second.content, first.content);
  const statsAfter = lstatSync(second.filePath as string);
  assert.equal(statsAfter.ino, statsBefore.ino);
  assert.equal(statsAfter.mtimeMs, statsBefore.mtimeMs);
});

test('已存在残留文件被改写/截断/0 字节/符号链接/目录时降级并只告警一次', (t) => {
  const { root, dir } = createProject(t);
  mkdirSync(dir, { recursive: true });
  const content = 'z'.repeat(128);
  const filePath = path.join(dir, `${sha256(content)}.txt`);
  writeFileSync(filePath, 'tampered', 'utf8');

  const warnings: string[] = [];
  const options = {
    dir,
    thresholdBytes: 32,
    previewBytes: 16,
    projectRoot: root,
    warn: (message: string) => warnings.push(message),
  };
  const first = offloadToolResult(content, options);
  assert.deepEqual(first, { content, offloaded: false });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /^工具结果外置失败，已回退为原样返回：/);
  assert.match(warnings[0] ?? '', /手工清理/);
  assert.match(warnings[0] ?? '', /重启进程/);
  // 不删除残留文件
  assert.equal(readFileSync(filePath, 'utf8'), 'tampered');

  const second = offloadToolResult(content, options);
  assert.deepEqual(second, { content, offloaded: false });
  assert.equal(warnings.length, 1);

  // 复位缓存后可再次校验并告警
  resetDamagedPathsForTest();
  offloadToolResult(content, options);
  assert.equal(warnings.length, 2);

  // 符号链接残留
  resetDamagedPathsForTest();
  const target = path.join(root, 'target.txt');
  writeFileSync(target, content, 'utf8');
  rmSync(filePath);
  symlinkSync(target, filePath);
  const linkWarnings: string[] = [];
  const linked = offloadToolResult(content, {
    ...options,
    warn: (message) => linkWarnings.push(message),
  });
  assert.deepEqual(linked, { content, offloaded: false });
  assert.equal(linkWarnings.length, 1);

  // 目录残留
  resetDamagedPathsForTest();
  rmSync(filePath);
  mkdirSync(filePath);
  const dirWarnings: string[] = [];
  const directory = offloadToolResult(content, {
    ...options,
    warn: (message) => dirWarnings.push(message),
  });
  assert.deepEqual(directory, { content, offloaded: false });
  assert.equal(dirWarnings.length, 1);
});

test('路径围栏：越界、等于根、符号链接、非目录段一律降级不抛错', (t) => {
  const { root } = createProject(t);
  const content = 'q'.repeat(128);
  const base = { thresholdBytes: 32, previewBytes: 16, projectRoot: root };

  const outsideWarnings: string[] = [];
  const outside = offloadToolResult(content, {
    ...base,
    dir: path.join(root, '..', 'escape'),
    warn: (message) => outsideWarnings.push(message),
  });
  assert.deepEqual(outside, { content, offloaded: false });
  assert.equal(outsideWarnings.length, 1);
  assert.match(outsideWarnings[0] ?? '', /^工具结果外置失败，已回退为原样返回：/);

  const equalWarnings: string[] = [];
  const equal = offloadToolResult(content, {
    ...base,
    dir: root,
    warn: (message) => equalWarnings.push(message),
  });
  assert.deepEqual(equal, { content, offloaded: false });
  assert.equal(equalWarnings.length, 1);

  // 路径段为符号链接（指向根外）
  const outsideTarget = mkdtempSync(path.join(tmpdir(), 'harness-result-store-outside-'));
  t.after(() => rmSync(outsideTarget, { recursive: true, force: true }));
  symlinkSync(outsideTarget, path.join(root, 'link-dir'));
  const linkWarnings: string[] = [];
  const linked = offloadToolResult(content, {
    ...base,
    dir: path.join(root, 'link-dir', 'results'),
    warn: (message) => linkWarnings.push(message),
  });
  assert.deepEqual(linked, { content, offloaded: false });
  assert.equal(linkWarnings.length, 1);
  assert.match(linkWarnings[0] ?? '', /符号链接/);

  // 路径段为普通文件
  writeFileSync(path.join(root, 'not-dir'), 'file', 'utf8');
  const fileWarnings: string[] = [];
  const asDir = offloadToolResult(content, {
    ...base,
    dir: path.join(root, 'not-dir', 'results'),
    warn: (message) => fileWarnings.push(message),
  });
  assert.deepEqual(asDir, { content, offloaded: false });
  assert.equal(fileWarnings.length, 1);
});

test('缺失目录按 0o700 递归创建并成功外置；默认 warn 带 [result-store] 前缀', (t) => {
  const { root, dir } = createProject(t);
  const content = 'w'.repeat(128);
  const result = offloadToolResult(content, {
    dir,
    thresholdBytes: 32,
    previewBytes: 16,
    projectRoot: root,
  });
  assert.equal(result.offloaded, true);
  assert.equal(statSync(dir).isDirectory(), true);
  assert.equal(statSync(dir).mode & 0o777, 0o700);

  const captured: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };
  try {
    const failed = offloadToolResult(content, {
      dir: path.join(root, '..', 'escape'),
      thresholdBytes: 32,
      previewBytes: 16,
      projectRoot: root,
    });
    assert.deepEqual(failed, { content, offloaded: false });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(captured.length, 1);
  assert.match(captured[0] ?? '', /^\[result-store\] 工具结果外置失败，已回退为原样返回：/);
});

test('result-store 不依赖 src/config/*，sliceUtf8Prefix 复用 src/tools/utf8.ts', () => {
  const source = readFileSync(
    path.join(import.meta.dirname, '..', '..', 'src', 'tools', 'result-store.ts'),
    'utf8',
  );
  assert.equal(source.includes('../config'), false);
  assert.equal(source.includes('./config'), false);
  assert.equal(source.includes("from './utf8.ts'"), true);
  assert.equal(source.includes('function sliceUtf8Prefix'), false);
});

test('共享围栏 fixture 三态：ok / 缺失可创建 / 坏链接与逃逸拒绝', (t) => {
  const { root, dir } = createProject(t);
  const content = 'v'.repeat(128);
  const base = { thresholdBytes: 32, previewBytes: 16, projectRoot: root };

  // ok：已存在目录
  mkdirSync(dir, { recursive: true });
  assert.equal(
    offloadToolResult(content, { ...base, dir, warn: () => assert.fail('不应告警') }).offloaded,
    true,
  );

  // missing：缺失尾段可创建
  const missingDir = path.join(root, 'nested', 'deep', 'results');
  assert.equal(
    offloadToolResult(content, { ...base, dir: missingDir, warn: () => assert.fail('不应告警') })
      .offloaded,
    true,
  );

  // bad：坏链接
  const badLink = path.join(root, 'bad-link');
  symlinkSync(path.join(root, 'missing-target'), badLink);
  const warnings: string[] = [];
  assert.equal(
    offloadToolResult(content, {
      ...base,
      dir: path.join(badLink, 'results'),
      warn: (message) => warnings.push(message),
    }).offloaded,
    false,
  );
  assert.equal(warnings.length, 1);
});
