import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ResolvedSkillsFilesConfig, ResolvedSkillsScriptsConfig } from '../config/types.ts';
import { HarnessError } from '../errors.ts';
import {
  buildProcessEnv,
  describeStatus,
  resolveProcessTimeout,
  resolveShellFile,
  runProcess,
} from '../tools/builtin/process.ts';
import { decodeUtf8Prefix, normalizeReadPositiveInteger, readTextFileLines } from '../tools/builtin/text-read.ts';
import { MAX_READ_LIMIT } from '../tools/builtin/types.ts';
import { resolveWorkspacePath } from '../tools/builtin/workspace.ts';
import type { ResolvedWorkspacePath, WorkspaceContext } from '../tools/builtin/workspace.ts';
import type { JsonSchema, ToolDefinition } from '../types.ts';
import { listSkillResources } from './resources.ts';
import type { SkillDefinition } from './types.ts';

export interface SkillToolsOptions {
  skills: ReadonlyMap<string, SkillDefinition>;
  contexts: ReadonlyMap<string, WorkspaceContext>;
  scripts: ResolvedSkillsScriptsConfig;
  files: ResolvedSkillsFilesConfig;
  /** 测试注入的环境变量来源，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

const USE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
  },
  required: ['name'],
  additionalProperties: false,
};

const READ_FILE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    path: { type: 'string', minLength: 1 },
    offset: { type: 'integer', minimum: 1 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LIMIT },
  },
  required: ['name', 'path'],
  additionalProperties: false,
};

const RUN_SCRIPT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    script: { type: 'string', minLength: 1 },
    args: { type: 'array', items: { type: 'string', maxLength: 4096 }, maxItems: 64 },
    timeoutMs: { type: 'integer', minimum: 1 },
  },
  required: ['name', 'script'],
  additionalProperties: false,
};

interface UseInput {
  name: string;
}

interface ReadFileInput {
  name: string;
  path: string;
  offset?: number;
  limit?: number;
}

interface RunScriptInput {
  name: string;
  script: string;
  args?: string[];
  timeoutMs?: number;
}

/** 创建三个全局通用工具；至少在存在 1 个 Skill 时由 SkillRegistry 调用。 */
export function createSkillTools(options: SkillToolsOptions): ToolDefinition[] {
  return [
    createSkillUseTool(options),
    createSkillReadFileTool(options),
    createSkillRunScriptTool(options),
  ];
}

function createSkillUseTool(options: SkillToolsOptions): ToolDefinition<UseInput, string> {
  return {
    name: 'skill__use',
    description:
      'Load a skill: returns its SKILL.md instructions, metadata, allowed-tools (if declared), and a resource list of files under the skill directory. Call this before acting on a skill; use skill__read_file or skill__run_script for resources.',
    inputSchema: USE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      const skill = requireSkill(options.skills, input.name);
      const resources = await listSkillResources(skill.dir);
      return formatSkillUse(skill, resources, options.files.maxReadBytes);
    },
  };
}

function createSkillReadFileTool(options: SkillToolsOptions): ToolDefinition<ReadFileInput, string> {
  const defaultLimit = Math.min(
    normalizeReadPositiveInteger(options.files.defaultLimit, 1000),
    MAX_READ_LIMIT,
  );
  return {
    name: 'skill__read_file',
    description:
      `Read a UTF-8 text file from a skill directory by a path relative to its root, with 1-based line numbers (default ${defaultLimit} lines, max ${MAX_READ_LIMIT}). Rejects absolute paths, ".." segments, symlink escapes, directories, binary files, and files larger than the configured limit (SKILL.md is exempt so offset/limit paging always works). Long output is truncated with a next-offset hint.`,
    inputSchema: READ_FILE_SCHEMA,
    async execute(input, context) {
      context.signal?.throwIfAborted();
      requireSkill(options.skills, input.name);
      const contextRoot = requireSkillContext(options.contexts, input.name);
      validateRelativeInputPath(input.path);
      const resolved = await resolveSkillFile(contextRoot, input.path, 'SKILL_FILE_NOT_FOUND');
      const size = await requireRegularSkillFile(resolved, input.path, 'SKILL_FILE_NOT_FOUND');
      // SKILL.md 允许按 offset/limit 分段读取：skill__use 正文截断后会引导模型回读它，
      // 若同样被 maxReadBytes 拒绝会形成死循环。
      const isSkillMarkdown = resolved.relative === 'SKILL.md';
      if (!isSkillMarkdown && size > options.files.maxReadBytes) {
        throw new HarnessError(
          `Skill file is too large (${size} bytes exceeds ${options.files.maxReadBytes} bytes): ${resolved.relative}`,
          { code: 'SKILL_FILE_TOO_LARGE' },
        );
      }
      const offset = normalizeReadPositiveInteger(input.offset, 1);
      const limit = Math.min(
        normalizeReadPositiveInteger(input.limit, defaultLimit),
        MAX_READ_LIMIT,
      );
      return readTextFileLines({
        absolute: resolved.absolute,
        displayPath: resolved.relative,
        offset,
        limit,
        maxReadBytes: options.files.maxReadBytes,
        errorCodes: {
          binary: 'SKILL_FILE_BINARY',
          offsetOutOfRange: 'SKILL_FILE_NOT_FOUND',
        },
      });
    },
  };
}

function createSkillRunScriptTool(
  options: SkillToolsOptions,
): ToolDefinition<RunScriptInput, string> {
  return {
    name: 'skill__run_script',
    description:
      'Run a script under a skill\'s scripts/ directory in a child process with argv passed directly (no shell interpolation), stdin closed, minimal environment variables, and a timeout. Disabled unless configured in a trusted config layer. Built-in interpreters: .js / .mjs (current Node) and .sh (POSIX shell); other extensions must be registered in skills.scripts.interpreters.',
    inputSchema: RUN_SCRIPT_SCHEMA,
    async execute(input, context) {
      const signal = context.signal;
      signal?.throwIfAborted();
      requireSkill(options.skills, input.name);
      if (!options.scripts.enabled) {
        throw new HarnessError(
          'Skill script execution is disabled; enable skills.scripts.enabled in a trusted config layer',
          { code: 'SKILL_SCRIPT_NOT_ALLOWED' },
        );
      }
      const contextRoot = requireSkillContext(options.contexts, input.name);
      validateRelativeInputPath(input.script);
      const resolved = await resolveSkillFile(contextRoot, input.script, 'SKILL_SCRIPT_NOT_FOUND');
      if (!resolved.relative.startsWith('scripts/')) {
        throw new HarnessError(`Script must be inside the skill scripts/ directory: ${input.script}`, {
          code: 'SKILL_PATH_ESCAPE',
        });
      }
      const scriptsDir = path.join(contextRoot.root, 'scripts');
      const realScriptsDir = await resolveScriptsDirectory(scriptsDir, contextRoot.root);
      if (!isInsideDirectory(realScriptsDir, resolved.absolute)) {
        throw new HarnessError(`Script escapes the skill scripts/ directory: ${input.script}`, {
          code: 'SKILL_PATH_ESCAPE',
        });
      }
      await requireRegularSkillFile(resolved, input.script, 'SKILL_SCRIPT_NOT_FOUND');

      const env = buildProcessEnv({
        env: options.env,
        passthroughKeys: options.scripts.envPassthrough,
      });
      const interpreter = resolveInterpreter(
        resolved.absolute,
        options.scripts.interpreters,
        env,
      );
      return await executeSkillScript({
        interpreter,
        scriptPath: resolved.absolute,
        args: input.args ?? [],
        cwd: contextRoot.root,
        env,
        timeoutMs: resolveProcessTimeout(options.scripts.timeoutMs, input.timeoutMs),
        maxOutputBytes: options.scripts.maxOutputBytes,
        signal,
      });
    },
  };
}

async function executeSkillScript(params: {
  interpreter: { file: string; args: string[] };
  scriptPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal | undefined;
}): Promise<string> {
  const result = await runProcess({
    file: params.interpreter.file,
    args: [...params.interpreter.args, params.scriptPath, ...params.args],
    cwd: params.cwd,
    env: params.env,
    timeoutMs: params.timeoutMs,
    maxOutputBytes: params.maxOutputBytes,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  });
  if (result.kind === 'abort') {
    throw result.abortReason ?? new DOMException('The operation was aborted', 'AbortError');
  }
  if (result.kind === 'timeout') {
    throw new HarnessError(`Skill script timed out after ${params.timeoutMs} ms\n${result.output}`, {
      code: 'SKILL_SCRIPT_FAILED',
    });
  }
  if (result.kind === 'spawn_error') {
    const failure = result.spawnError ?? new Error('unknown spawn error');
    const suffix = result.output === '' ? '' : `\n${result.output}`;
    throw new HarnessError(`Failed to start skill script: ${failure.message}${suffix}`, {
      code: 'SKILL_SCRIPT_FAILED',
      cause: failure,
    });
  }
  if (result.exitCode !== 0) {
    throw new HarnessError(
      `Skill script failed (${describeStatus(result.exitCode, result.terminationSignal)})\n${result.output}`,
      { code: 'SKILL_SCRIPT_FAILED' },
    );
  }
  return result.output;
}

function requireSkill(
  skills: ReadonlyMap<string, SkillDefinition>,
  name: string,
): SkillDefinition {
  const skill = skills.get(name);
  if (skill === undefined) {
    throw new HarnessError(`Skill not found: ${name}`, { code: 'SKILL_NOT_FOUND' });
  }
  return skill;
}

function requireSkillContext(
  contexts: ReadonlyMap<string, WorkspaceContext>,
  name: string,
): WorkspaceContext {
  const context = contexts.get(name);
  if (context === undefined) {
    throw new HarnessError(`Skill not found: ${name}`, { code: 'SKILL_NOT_FOUND' });
  }
  return context;
}

function validateRelativeInputPath(inputPath: string): void {
  if (
    inputPath.includes('\0') ||
    path.isAbsolute(inputPath) ||
    /^[A-Za-z]:[\\/]/.test(inputPath)
  ) {
    throw new HarnessError(`Path must be relative to the skill root: ${inputPath}`, {
      code: 'SKILL_PATH_ESCAPE',
    });
  }
  const segments = inputPath.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new HarnessError(`Path must not contain ".." segments: ${inputPath}`, {
      code: 'SKILL_PATH_ESCAPE',
    });
  }
}

async function resolveSkillFile(
  context: WorkspaceContext,
  inputPath: string,
  notFoundCode: 'SKILL_FILE_NOT_FOUND' | 'SKILL_SCRIPT_NOT_FOUND',
): Promise<ResolvedWorkspacePath> {
  try {
    return await resolveWorkspacePath(context, inputPath);
  } catch (error) {
    if (error instanceof HarnessError) {
      if (error.code === 'TOOL_NOT_FOUND') {
        throw new HarnessError(`Skill file not found: ${inputPath}`, {
          code: notFoundCode,
          cause: error,
        });
      }
      if (error.code === 'TOOL_PATH_OUTSIDE_WORKSPACE' || error.code === 'TOOL_PATH_INVALID') {
        throw new HarnessError(`Path escapes skill directory: ${inputPath}`, {
          code: 'SKILL_PATH_ESCAPE',
          cause: error,
        });
      }
    }
    throw error;
  }
}

async function requireRegularSkillFile(
  resolved: ResolvedWorkspacePath,
  inputPath: string,
  notFoundCode: 'SKILL_FILE_NOT_FOUND' | 'SKILL_SCRIPT_NOT_FOUND',
): Promise<number> {
  let info;
  try {
    info = await stat(resolved.absolute);
  } catch (cause) {
    throw new HarnessError(`Skill file not found: ${inputPath}`, {
      code: notFoundCode,
      cause,
    });
  }
  if (!info.isFile()) {
    throw new HarnessError(`Skill path is a directory, not a file: ${inputPath}`, {
      code: notFoundCode,
    });
  }
  return info.size;
}

async function resolveScriptsDirectory(scriptsDir: string, skillRoot: string): Promise<string> {
  let info;
  try {
    info = await stat(scriptsDir);
  } catch {
    throw new HarnessError('Skill has no scripts/ directory', { code: 'SKILL_SCRIPT_NOT_FOUND' });
  }
  if (!info.isDirectory()) {
    throw new HarnessError('Skill scripts/ path is not a directory', {
      code: 'SKILL_SCRIPT_NOT_FOUND',
    });
  }
  let real: string;
  try {
    real = await realpath(scriptsDir);
  } catch {
    throw new HarnessError('Skill scripts/ directory cannot be resolved', {
      code: 'SKILL_SCRIPT_NOT_FOUND',
    });
  }
  if (!isInsideDirectory(skillRoot, real)) {
    throw new HarnessError('Skill scripts/ directory escapes the skill root', {
      code: 'SKILL_PATH_ESCAPE',
    });
  }
  return real;
}

function resolveInterpreter(
  scriptPath: string,
  interpreters: Record<string, string>,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[] } {
  const extension = path.extname(scriptPath).toLowerCase();
  if (extension === '.js' || extension === '.mjs') {
    return { file: process.execPath, args: [] };
  }
  if (extension === '.sh') {
    return { file: resolveShellFile(env), args: [] };
  }
  const registered = interpreters[extension];
  if (registered === undefined) {
    throw new HarnessError(
      `No interpreter registered for skill script extension "${extension || '(none)'}"; register it in skills.scripts.interpreters`,
      { code: 'SKILL_INTERPRETER_NOT_REGISTERED' },
    );
  }
  return { file: registered, args: [] };
}

function formatSkillUse(
  skill: SkillDefinition,
  resources: Awaited<ReturnType<typeof listSkillResources>>,
  maxBodyBytes: number,
): string {
  const { metadata } = skill;
  const lines = [`# Skill: ${metadata.name}`, `description: ${metadata.description}`];
  if (metadata.license !== undefined) {
    lines.push(`license: ${metadata.license}`);
  }
  if (metadata.compatibility !== undefined) {
    lines.push(`compatibility: ${metadata.compatibility}`);
  }
  if (metadata.metadata !== undefined) {
    lines.push('metadata:');
    for (const [key, value] of Object.entries(metadata.metadata)) {
      lines.push(`  ${key}: ${value}`);
    }
  }
  if (metadata.allowedToolsRaw !== undefined) {
    lines.push(
      `allowed-tools: ${metadata.allowedToolsRaw} (experimental; not enforced by this harness)`,
    );
  }

  lines.push('', '## Resources');
  if (resources.length === 0) {
    lines.push('(no additional files)');
  } else {
    for (const entry of resources) {
      if (entry.type === 'directory') {
        lines.push(`- ${entry.path}/ (directory)`);
        continue;
      }
      const tags = ['file', `${entry.bytes ?? 0} bytes`];
      if (entry.binary === true) {
        tags.push('binary');
      } else if (entry.binary === 'unscanned') {
        // 超大文件未做 NUL 扫描，按 binary 对待并显式说明未扫描，不伪装成已确认二进制。
        tags.push('binary', 'unscanned');
      }
      lines.push(`- ${entry.path} (${tags.join(', ')})`);
    }
  }

  const bodyBytes = Buffer.byteLength(skill.body, 'utf8');
  const truncated = bodyBytes > maxBodyBytes;
  const body = truncated
    ? decodeUtf8Prefix(Buffer.from(skill.body, 'utf8'), maxBodyBytes)
    : skill.body;
  lines.push('', '## Instructions', body === '' ? '(empty)' : body);
  if (truncated) {
    lines.push(
      '',
      `[SKILL.md body truncated at ${maxBodyBytes} bytes; use skill__read_file with path "SKILL.md" and offset/limit to read the rest]`,
    );
  }
  return lines.join('\n');
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
