import { strict as assert } from 'node:assert';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HarnessError } from '../../../src/errors.ts';
import { createFileTools } from '../../../src/tools/builtin/fs-tools.ts';
import { DEFAULT_MAX_READ_BYTES } from '../../../src/tools/builtin/types.ts';
import { createWorkspaceContext } from '../../../src/tools/builtin/workspace.ts';
import { validateSchema } from '../../../src/tools/schema.ts';
import type { ToolDefinition } from '../../../src/types.ts';

interface FsFixture {
  root: string;
  tools: ToolDefinition[];
  call(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

async function setup(
  t: TestContext,
  options: { maxReadBytes?: number; readDefaultLimit?: number } = {},
): Promise<FsFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-fs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = await createWorkspaceContext(root);
  const tools = createFileTools(workspace, {
    maxReadBytes: options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    ...(options.readDefaultLimit !== undefined
      ? { readDefaultLimit: options.readDefaultLimit }
      : {}),
  });
  const call: FsFixture['call'] = (name, input, signal) => {
    const tool = tools.find((item) => item.name === name);
    if (!tool) throw new Error(`missing tool: ${name}`);
    return Promise.resolve(tool.execute(input, { sessionId: 'test', callId: 'test', signal }));
  };
  return { root, tools, call };
}

async function createOutsideDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-fs-outside-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function expectHarnessError(promise: Promise<unknown>, code: string): Promise<HarnessError> {
  let caught: unknown;
  await assert.rejects(promise, (error: unknown) => {
    caught = error;
    return error instanceof HarnessError && error.code === code;
  });
  assert.ok(caught instanceof HarnessError);
  return caught;
}

test('createFileTools：工具顺序与输入 schema 契约', async (t) => {
  const { tools } = await setup(t);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['read_file', 'write_file', 'edit_file', 'delete_file'],
  );
  for (const tool of tools) {
    assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.deepEqual(validateSchema(tool.inputSchema), []);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(tools[0]?.inputSchema, {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 2000 },
    },
    required: ['path'],
    additionalProperties: false,
  });
  assert.deepEqual(tools[1]?.inputSchema, {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      content: { type: 'string' },
      overwrite: { type: 'boolean' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  });
  assert.deepEqual(tools[2]?.inputSchema, {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      oldString: { type: 'string', minLength: 1 },
      newString: { type: 'string' },
      replaceAll: { type: 'boolean' },
    },
    required: ['path', 'oldString', 'newString'],
    additionalProperties: false,
  });
  assert.deepEqual(tools[3]?.inputSchema, {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
    },
    required: ['path'],
    additionalProperties: false,
  });
});

test('read_file：输出 6 位右对齐行号，支持绝对路径与末尾无换行', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'a.txt');
  await writeFile(file, 'alpha\nbeta\ngamma\n');

  const text = (await call('read_file', { path: 'a.txt' })) as string;
  assert.equal(text, '     1\talpha\n     2\tbeta\n     3\tgamma\n');

  // 绝对路径落在工作区内时同样可读。
  assert.equal((await call('read_file', { path: file })) as string, text);

  await writeFile(path.join(root, 'no-newline.txt'), 'one\ntwo');
  assert.equal((await call('read_file', { path: 'no-newline.txt' })) as string, '     1\tone\n     2\ttwo\n');
});

test('read_file：offset 与 limit 控制起止行并给出 next offset', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'lines.txt'), 'one\ntwo\nthree\nfour\nfive\n');

  assert.equal(
    (await call('read_file', { path: 'lines.txt', offset: 2, limit: 2 })) as string,
    '     2\ttwo\n     3\tthree\n[truncated: showing lines 2-3; next offset=4]',
  );
  // 恰好读到文件末尾时不追加截断标记。
  assert.equal(
    (await call('read_file', { path: 'lines.txt', offset: 4, limit: 2 })) as string,
    '     4\tfour\n     5\tfive\n',
  );
});

test('read_file：默认读取 1000 行，readDefaultLimit 可配置且超过 2000 被钳制', async (t) => {
  const { root, call } = await setup(t);
  const lines = Array.from({ length: 1005 }, (_, index) => `line ${index + 1}`).join('\n');
  await writeFile(path.join(root, 'long.txt'), `${lines}\n`);

  const output = (await call('read_file', { path: 'long.txt' })) as string;
  const outputLines = output.split('\n');
  assert.equal(outputLines.length, 1001);
  assert.equal(outputLines[0], '     1\tline 1');
  assert.equal(outputLines[999], '  1000\tline 1000');
  assert.equal(outputLines[1000], '[truncated: showing lines 1-1000; next offset=1001]');

  const small = await setup(t, { readDefaultLimit: 2 });
  await writeFile(path.join(small.root, 'lines.txt'), 'one\ntwo\nthree\n');
  assert.equal(
    (await small.call('read_file', { path: 'lines.txt' })) as string,
    '     1\tone\n     2\ttwo\n[truncated: showing lines 1-2; next offset=3]',
  );

  const clamped = await setup(t, { readDefaultLimit: 5000 });
  const description = clamped.tools.find((tool) => tool.name === 'read_file')?.description ?? '';
  assert.match(description, /default 2000 lines, max 2000/);
});

test('read_file：按 maxReadBytes 截断并给出 next offset', async (t) => {
  const { root, call } = await setup(t, { maxReadBytes: 40 });
  await writeFile(path.join(root, 'wide.txt'), 'aaaaaaaaaa\nbbbbbbbbbb\ncccccccccc\n');

  assert.equal(
    (await call('read_file', { path: 'wide.txt' })) as string,
    '     1\taaaaaaaaaa\n     2\tbbbbbbbbbb\n[truncated: output limit reached; next offset=3]',
  );
});

test('read_file：首行超长时截断该行并明确说明无法按 offset 续读', async (t) => {
  const { root, call } = await setup(t, { maxReadBytes: 20 });
  const expected = (content: string): string =>
    `     1\t${content}\n[truncated: line 1 exceeds output limit; remainder of this line omitted and cannot be read via offset; next offset=2 if the file has more lines]`;

  await writeFile(path.join(root, 'long-line.txt'), `${'x'.repeat(100)}\n`);
  assert.equal(
    (await call('read_file', { path: 'long-line.txt' })) as string,
    expected('x'.repeat(13)),
  );

  await writeFile(path.join(root, 'long-tail.txt'), 'y'.repeat(100));
  assert.equal(
    (await call('read_file', { path: 'long-tail.txt' })) as string,
    expected('y'.repeat(13)),
  );
});

test('read_file：offset 越界报错，空文件默认读取返回空串', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'short.txt'), 'a\nb\n');
  const outOfRange = await expectHarnessError(
    call('read_file', { path: 'short.txt', offset: 5 }),
    'TOOL_OFFSET_OUT_OF_RANGE',
  );
  assert.match(outOfRange.message, /2 line/);

  await writeFile(path.join(root, 'empty.txt'), '');
  assert.equal((await call('read_file', { path: 'empty.txt' })) as string, '');
  const emptyOutOfRange = await expectHarnessError(
    call('read_file', { path: 'empty.txt', offset: 2 }),
    'TOOL_OFFSET_OUT_OF_RANGE',
  );
  assert.match(emptyOutOfRange.message, /0 line/);
});

test('read_file：无尾换行文件的总行数统计准确', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'no-newline.txt'), 'x\ny');
  const twoLines = await expectHarnessError(
    call('read_file', { path: 'no-newline.txt', offset: 3 }),
    'TOOL_OFFSET_OUT_OF_RANGE',
  );
  assert.match(twoLines.message, /has 2 line\(s\)/);

  await writeFile(path.join(root, 'oneline.txt'), 'z'.repeat(300 * 1024));
  const truncated = (await call('read_file', { path: 'oneline.txt' })) as string;
  assert.match(truncated, /remainder of this line omitted/);
  const oneLine = await expectHarnessError(
    call('read_file', { path: 'oneline.txt', offset: 2 }),
    'TOOL_OFFSET_OUT_OF_RANGE',
  );
  assert.match(oneLine.message, /has 1 line\(s\)/);
});

test('read_file：NUL 与非法 UTF-8 均报 TOOL_BINARY_FILE', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'nul.bin'), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(path.join(root, 'bad-utf8.bin'), Buffer.from([0x61, 0xff, 0xfe]));
  // 非法字节位于 8 KiB 嗅探范围之后，需由严格 UTF-8 解码器发现。
  await writeFile(
    path.join(root, 'late-bad.bin'),
    Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0xff])]),
  );

  await expectHarnessError(call('read_file', { path: 'nul.bin' }), 'TOOL_BINARY_FILE');
  await expectHarnessError(call('read_file', { path: 'bad-utf8.bin' }), 'TOOL_BINARY_FILE');
  await expectHarnessError(call('read_file', { path: 'late-bad.bin' }), 'TOOL_BINARY_FILE');
});

test('read_file 与 edit_file 对 8 KiB 之后的 NUL 判定一致', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(
    path.join(root, 'late-nul.bin'),
    Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00]), Buffer.from('tail\n')]),
  );

  await expectHarnessError(call('read_file', { path: 'late-nul.bin' }), 'TOOL_BINARY_FILE');
  await expectHarnessError(
    call('edit_file', { path: 'late-nul.bin', oldString: 'a', newString: 'b' }),
    'TOOL_BINARY_FILE',
  );
});

test('read_file：目录与工作区根目录报 TOOL_NOT_FILE', async (t) => {
  const { root, call } = await setup(t);
  await mkdir(path.join(root, 'dir'));
  await expectHarnessError(call('read_file', { path: 'dir' }), 'TOOL_NOT_FILE');
  await expectHarnessError(call('read_file', { path: '.' }), 'TOOL_NOT_FILE');
});

test('read_file：允许读取工作区内的符号链接，拒绝越界符号链接', { skip: process.platform === 'win32' }, async (t) => {
  const { root, call } = await setup(t);
  const outside = await createOutsideDir(t);
  await mkdir(path.join(root, 'real'));
  await writeFile(path.join(root, 'real', 'note.txt'), 'linked\n');
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  await symlink(path.join(root, 'real', 'note.txt'), path.join(root, 'link.txt'));
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));

  assert.equal((await call('read_file', { path: 'link.txt' })) as string, '     1\tlinked\n');
  await expectHarnessError(call('read_file', { path: 'escape.txt' }), 'TOOL_PATH_OUTSIDE_WORKSPACE');
  await expectHarnessError(
    call('read_file', { path: path.join(outside, 'secret.txt') }),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
});

test('write_file：自动创建父目录并返回字节与行数元数据', async (t) => {
  const { root, call } = await setup(t);
  const result = await call('write_file', { path: 'nested/deep/note.txt', content: 'hello\nworld\n' });
  assert.deepEqual(result, { path: 'nested/deep/note.txt', bytes: 12, lines: 2, created: true });
  assert.equal(await readFile(path.join(root, 'nested', 'deep', 'note.txt'), 'utf8'), 'hello\nworld\n');

  const utf8 = await call('write_file', { path: 'utf8.txt', content: '你好\n' });
  assert.deepEqual(utf8, { path: 'utf8.txt', bytes: 7, lines: 1, created: true });

  const empty = await call('write_file', { path: 'empty.txt', content: '' });
  assert.deepEqual(empty, { path: 'empty.txt', bytes: 0, lines: 0, created: true });
});

test('write_file：未设置 overwrite 时拒绝覆盖已存在文件', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'exist.txt');
  await writeFile(file, 'old');

  const error = await expectHarnessError(
    call('write_file', { path: 'exist.txt', content: 'new' }),
    'TOOL_ALREADY_EXISTS',
  );
  assert.match(error.message, /overwrite: true/);
  assert.equal(await readFile(file, 'utf8'), 'old');
});

test('write_file：overwrite 为 true 时覆盖并返回 created=false', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'exist.txt');
  await writeFile(file, 'old');

  const result = await call('write_file', { path: 'exist.txt', content: 'line1\nline2', overwrite: true });
  assert.deepEqual(result, { path: 'exist.txt', bytes: 11, lines: 2, created: false });
  assert.equal(await readFile(file, 'utf8'), 'line1\nline2');
});

test('write_file：覆盖已有文件时保留原权限位', { skip: process.platform === 'win32' }, async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'perm.txt');
  await writeFile(file, 'v1');
  await chmod(file, 0o600);

  await call('write_file', { path: 'perm.txt', content: 'v2', overwrite: true });
  const info = await stat(file);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), 'v2');
});

test('write_file：拒绝 NUL 内容、目录目标与符号链接目标', { skip: process.platform === 'win32' }, async (t) => {
  const { root, call } = await setup(t);

  await expectHarnessError(
    call('write_file', { path: 'bin.txt', content: 'a\0b' }),
    'TOOL_BINARY_FILE',
  );
  await assert.rejects(stat(path.join(root, 'bin.txt')));

  await mkdir(path.join(root, 'dir'));
  await expectHarnessError(
    call('write_file', { path: 'dir', content: 'x', overwrite: true }),
    'TOOL_NOT_FILE',
  );
  await expectHarnessError(
    call('write_file', { path: '.', content: 'x', overwrite: true }),
    'TOOL_NOT_FILE',
  );

  await writeFile(path.join(root, 'target.txt'), 'keep');
  await symlink(path.join(root, 'target.txt'), path.join(root, 'link.txt'));
  await expectHarnessError(
    call('write_file', { path: 'link.txt', content: 'hack', overwrite: true }),
    'TOOL_NOT_FILE',
  );
  assert.equal(await readFile(path.join(root, 'target.txt'), 'utf8'), 'keep');
});

test('write_file：拒绝指向工作区外的路径', async (t) => {
  const { call } = await setup(t);
  await expectHarnessError(
    call('write_file', { path: '../escape.txt', content: 'x' }),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
});

test('write_file：开始前取消时抛 AbortError 且不落盘', async (t) => {
  const { root, call } = await setup(t);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    call('write_file', { path: 'aborted.txt', content: 'x' }, controller.signal),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'AbortError');
      assert.ok(!(error instanceof HarnessError));
      return true;
    },
  );
  await assert.rejects(stat(path.join(root, 'aborted.txt')));
});

test('edit_file：唯一匹配替换并返回行号与简短 diff', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'app.ts');
  await writeFile(file, 'const timeout = 1000;\nconst name = "a";\n');

  const result = await call('edit_file', {
    path: 'app.ts',
    oldString: '1000',
    newString: '5000',
  });
  assert.deepEqual(result, {
    path: 'app.ts',
    replacements: 1,
    lines: [1],
    diff: '- const timeout = 1000;\n+ const timeout = 5000;',
  });
  assert.equal(await readFile(file, 'utf8'), 'const timeout = 5000;\nconst name = "a";\n');
});

test('edit_file：未命中报 TOOL_EDIT_NOT_FOUND，歧义报 TOOL_EDIT_NOT_UNIQUE 并列出前 5 个行号', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'doc.txt'), 'alpha\nbeta\ngamma\n');

  await expectHarnessError(
    call('edit_file', { path: 'doc.txt', oldString: 'missing', newString: 'x' }),
    'TOOL_EDIT_NOT_FOUND',
  );
  await expectHarnessError(
    call('edit_file', { path: 'nope.txt', oldString: 'a', newString: 'b' }),
    'TOOL_NOT_FOUND',
  );

  await writeFile(path.join(root, 'dup.txt'), 'dup\nmid\ndup\nmid\ndup\n');
  const ambiguous = await expectHarnessError(
    call('edit_file', { path: 'dup.txt', oldString: 'dup', newString: 'x' }),
    'TOOL_EDIT_NOT_UNIQUE',
  );
  assert.match(ambiguous.message, /matched 3 times/);
  assert.match(ambiguous.message, /lines 1, 3, 5/);

  await writeFile(path.join(root, 'many.txt'), 'x\nx\nx\nx\nx\nx\n');
  const truncated = await expectHarnessError(
    call('edit_file', { path: 'many.txt', oldString: 'x', newString: 'y' }),
    'TOOL_EDIT_NOT_UNIQUE',
  );
  assert.match(truncated.message, /lines 1, 2, 3, 4, 5\)/);
});

test('edit_file：replaceAll 替换所有匹配', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'dup.txt');
  await writeFile(file, 'dup\nmid\ndup\n');

  const result = await call('edit_file', {
    path: 'dup.txt',
    oldString: 'dup',
    newString: 'DUP',
    replaceAll: true,
  });
  assert.deepEqual(result, {
    path: 'dup.txt',
    replacements: 2,
    lines: [1, 3],
    diff: '- dup\n+ DUP\n- dup\n+ DUP',
  });
  assert.equal(await readFile(file, 'utf8'), 'DUP\nmid\nDUP\n');
});

test('edit_file：原样保留 CRLF 与 BOM', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'win.txt');
  await writeFile(file, '\uFEFFline1\r\nline2\r\nline3\r\n');

  const result = await call('edit_file', { path: 'win.txt', oldString: 'line2', newString: 'LINE2' });
  assert.deepEqual(result, {
    path: 'win.txt',
    replacements: 1,
    lines: [2],
    diff: '- line2\n+ LINE2',
  });
  assert.equal(await readFile(file, 'utf8'), '\uFEFFline1\r\nLINE2\r\nline3\r\n');
  const raw = await readFile(file);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

test('edit_file：超过 2 MiB 报 TOOL_FILE_TOO_LARGE', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'big.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));

  const error = await expectHarnessError(
    call('edit_file', { path: 'big.txt', oldString: 'a', newString: 'b' }),
    'TOOL_FILE_TOO_LARGE',
  );
  assert.match(error.message, /write_file/);
});

test('edit_file：拒绝二进制、目录、符号链接与根目录', { skip: process.platform === 'win32' }, async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'nul.bin'), Buffer.from('abc\0def'));
  await writeFile(path.join(root, 'bad.bin'), Buffer.from([0x61, 0xff, 0x62]));
  await mkdir(path.join(root, 'dir'));
  await writeFile(path.join(root, 'target.txt'), 'target');
  await symlink(path.join(root, 'target.txt'), path.join(root, 'link.txt'));

  await expectHarnessError(
    call('edit_file', { path: 'nul.bin', oldString: 'abc', newString: 'x' }),
    'TOOL_BINARY_FILE',
  );
  await expectHarnessError(
    call('edit_file', { path: 'bad.bin', oldString: 'a', newString: 'x' }),
    'TOOL_BINARY_FILE',
  );
  await expectHarnessError(
    call('edit_file', { path: 'dir', oldString: 'a', newString: 'x' }),
    'TOOL_NOT_FILE',
  );
  await expectHarnessError(
    call('edit_file', { path: '.', oldString: 'a', newString: 'x' }),
    'TOOL_NOT_FILE',
  );
  await expectHarnessError(
    call('edit_file', { path: 'link.txt', oldString: 'target', newString: 'x' }),
    'TOOL_NOT_FILE',
  );
  assert.equal(await readFile(path.join(root, 'target.txt'), 'utf8'), 'target');
});

test('edit_file：diff 超过 20 行时截断并追加标记', async (t) => {
  const { root, call } = await setup(t);
  const lines = Array.from({ length: 30 }, (_, index) => `row-${index}`);
  const file = path.join(root, 'many-lines.txt');
  await writeFile(file, `${lines.join('\n')}\n`);

  const oldString = lines.slice(0, 15).join('\n');
  const newString = lines
    .slice(0, 15)
    .map((_, index) => `new-row-${index}`)
    .join('\n');
  const result = (await call('edit_file', { path: 'many-lines.txt', oldString, newString })) as {
    replacements: number;
    lines: number[];
    diff: string;
  };

  assert.equal(result.replacements, 1);
  assert.deepEqual(result.lines, [1]);
  assert.equal(result.diff.split('\n').length, 20);
  assert.ok(result.diff.endsWith('[diff truncated]'));
  const content = await readFile(file, 'utf8');
  assert.ok(content.startsWith('new-row-0\n'));
  assert.ok(content.endsWith('row-29\n'));
});

test('edit_file：同单行多次命中 replaceAll 时 diff 去重', async (t) => {
  const { root, call } = await setup(t);
  await writeFile(path.join(root, 'same-line.txt'), 'foo foo foo foo\n');

  const result = await call('edit_file', {
    path: 'same-line.txt',
    oldString: 'foo',
    newString: 'bar',
    replaceAll: true,
  });
  assert.deepEqual(result, {
    path: 'same-line.txt',
    replacements: 4,
    lines: [1],
    diff: '- foo foo foo foo\n+ bar bar bar bar',
  });
});

test('edit_file：单行大文件的 diff 受单行长度与总字节上限约束', async (t) => {
  const { root, call } = await setup(t);
  const file = path.join(root, 'oneline.txt');
  await writeFile(file, `${'a'.repeat(1_000_000)}NEEDLE${'b'.repeat(1_000_000)}`);

  const single = (await call('edit_file', {
    path: 'oneline.txt',
    oldString: 'NEEDLE',
    newString: 'CHANGED',
  })) as { diff: string };
  assert.ok(Buffer.byteLength(single.diff, 'utf8') < 2048);
  assert.ok(single.diff.includes('chars omitted'));

  const manyLine = path.join(root, 'wide-lines.txt');
  await writeFile(manyLine, `${Array.from({ length: 12 }, () => 'x'.repeat(300)).join('\n')}\n`);
  const bounded = (await call('edit_file', {
    path: 'wide-lines.txt',
    oldString: 'x',
    newString: 'y',
    replaceAll: true,
  })) as { diff: string };
  assert.ok(Buffer.byteLength(bounded.diff, 'utf8') <= 4096);
  assert.ok(bounded.diff.endsWith('[diff truncated]'));
});

test('delete_file：删除普通文件并返回相对路径', async (t) => {
  const { root, call } = await setup(t);
  await mkdir(path.join(root, 'tmp'));
  const file = path.join(root, 'tmp', 'old.log');
  await writeFile(file, 'log');

  const result = await call('delete_file', { path: 'tmp/old.log' });
  assert.deepEqual(result, { path: 'tmp/old.log', deleted: true });
  await assert.rejects(stat(file));
});

test('delete_file：不存在、目录、符号链接、根目录均被拒绝', { skip: process.platform === 'win32' }, async (t) => {
  const { root, call } = await setup(t);

  await expectHarnessError(call('delete_file', { path: 'missing.txt' }), 'TOOL_NOT_FOUND');

  await mkdir(path.join(root, 'dir'));
  await expectHarnessError(call('delete_file', { path: 'dir' }), 'TOOL_NOT_FILE');

  await writeFile(path.join(root, 'target.txt'), 'keep');
  await symlink(path.join(root, 'target.txt'), path.join(root, 'link.txt'));
  await expectHarnessError(call('delete_file', { path: 'link.txt' }), 'TOOL_NOT_FILE');
  assert.equal(await readFile(path.join(root, 'target.txt'), 'utf8'), 'keep');
  assert.ok((await lstat(path.join(root, 'link.txt'))).isSymbolicLink());

  await expectHarnessError(call('delete_file', { path: '.' }), 'TOOL_PATH_INVALID');

  const outside = await createOutsideDir(t);
  const secret = path.join(outside, 'secret.txt');
  await writeFile(secret, 'secret');
  await expectHarnessError(call('delete_file', { path: secret }), 'TOOL_PATH_OUTSIDE_WORKSPACE');
  assert.equal(await readFile(secret, 'utf8'), 'secret');
});
