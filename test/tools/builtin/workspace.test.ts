import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createWorkspaceContext,
  resolveWorkspacePath,
} from '../../../src/tools/builtin/workspace.ts';

async function makeTempDir(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-ws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function assertRejectsWithCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code?: string }).code, code);
    return true;
  });
}

test('createWorkspaceContext：校验目录并解析真实路径', async (t) => {
  const root = await makeTempDir(t);
  const workspace = await createWorkspaceContext(root);
  assert.equal(workspace.root, await realpath(root));

  await assertRejectsWithCode(
    createWorkspaceContext(path.join(root, 'missing')),
    'TOOL_WORKSPACE_INVALID',
  );
  const file = path.join(root, 'file.txt');
  await writeFile(file, 'x');
  await assertRejectsWithCode(createWorkspaceContext(file), 'TOOL_WORKSPACE_INVALID');
  await assertRejectsWithCode(createWorkspaceContext(''), 'TOOL_WORKSPACE_INVALID');
});

test('resolveWorkspacePath：解析工作区内相对与绝对路径', async (t) => {
  const root = await makeTempDir(t);
  const workspace = await createWorkspaceContext(root);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'app.ts'), 'hi');

  const relative = await resolveWorkspacePath(workspace, 'src/app.ts');
  assert.equal(relative.exists, true);
  assert.equal(relative.isSymbolicLink, false);
  assert.equal(relative.relative, 'src/app.ts');
  assert.equal(relative.absolute, path.join(workspace.root, 'src', 'app.ts'));

  const absolute = await resolveWorkspacePath(workspace, path.join(root, 'src', 'app.ts'));
  assert.equal(absolute.absolute, relative.absolute);

  const dot = await resolveWorkspacePath(workspace, '.');
  assert.equal(dot.relative, '');
  assert.equal(dot.exists, true);
});

test('resolveWorkspacePath：拒绝目录穿越与兄弟前缀目录', async (t) => {
  const root = await makeTempDir(t);
  const sibling = `${root}-evil`;
  await mkdir(sibling);
  t.after(() => rm(sibling, { recursive: true, force: true }));
  await writeFile(path.join(sibling, 'secret.txt'), 'secret');
  const workspace = await createWorkspaceContext(root);

  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, `../${path.basename(sibling)}/secret.txt`),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, '..'),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, path.join(sibling, 'secret.txt')),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
});

test('resolveWorkspacePath：目标不存在与 allowMissing', async (t) => {
  const root = await makeTempDir(t);
  const workspace = await createWorkspaceContext(root);

  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'new/file.txt'),
    'TOOL_NOT_FOUND',
  );
  const missing = await resolveWorkspacePath(workspace, 'new/file.txt', {
    allowMissing: true,
  });
  assert.equal(missing.exists, false);
  assert.equal(missing.relative, 'new/file.txt');
  assert.equal(missing.absolute, path.join(workspace.root, 'new', 'file.txt'));
});

test('resolveWorkspacePath：符号链接逃逸与内部链接', { skip: process.platform === 'win32' }, async (t) => {
  const root = await makeTempDir(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'harness-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  await mkdir(path.join(root, 'real'));
  await writeFile(path.join(root, 'real', 'inside.txt'), 'inside');
  await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-file.txt'));
  await symlink(outside, path.join(root, 'escape-dir'));
  await symlink(path.join(root, 'real', 'inside.txt'), path.join(root, 'inside-link.txt'));
  const workspace = await createWorkspaceContext(root);

  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'escape-file.txt'),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'escape-dir/secret.txt'),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'escape-dir/new.txt', { allowMissing: true }),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );

  const insideLink = await resolveWorkspacePath(workspace, 'inside-link.txt');
  assert.equal(insideLink.exists, true);
  assert.equal(insideLink.isSymbolicLink, true);
  assert.equal(insideLink.relative, 'real/inside.txt');

  // 悬空符号链接按不存在处理。
  await symlink(path.join(root, 'missing-target.txt'), path.join(root, 'dangling.txt'));
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'dangling.txt'),
    'TOOL_NOT_FOUND',
  );
});

test('resolveWorkspacePath：拒绝空路径与 NUL', async (t) => {
  const root = await makeTempDir(t);
  const workspace = await createWorkspaceContext(root);
  await assertRejectsWithCode(resolveWorkspacePath(workspace, ''), 'TOOL_PATH_INVALID');
  await assertRejectsWithCode(
    resolveWorkspacePath(workspace, 'a\0b'),
    'TOOL_PATH_INVALID',
  );
});
