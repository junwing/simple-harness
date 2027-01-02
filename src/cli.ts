#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { Agent } from './agent.ts';
import { loadHarnessConfig } from './config/index.ts';
import type { ResolvedConfig } from './config/index.ts';
import { HarnessError } from './errors.ts';
import { createHarnessFromConfig } from './runtime/bootstrap.ts';
import type { HarnessRuntime } from './runtime/bootstrap.ts';
import { sliceUtf8Prefix } from './tools/utf8.ts';
import type { ToolCall, ToolResult } from './types.ts';

export interface CliConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface TextWriter {
  write(chunk: string): unknown;
  /** 是否连接 TTY；用于判定实时状态行是否启用。 */
  isTTY?: boolean;
  /** 终端列宽；缺省时按 80 列处理。 */
  columns?: number;
}

export interface CliWriters {
  stdout: TextWriter;
  stderr: TextWriter;
}

/** 解析后的 CLI 选项。 */
export interface CliArgs {
  config?: string;
  profile?: string;
  model?: string;
  session?: string;
  trustProject?: boolean;
  help: boolean;
}

/** 手写用法说明，输出到 stdout 或错误路径的 stderr。 */
export const CLI_USAGE = `用法：harness [选项]

选项：
  --config <path>   指定配置文件（跳过自动发现）
  --profile <name>  选择运行时 profile
  --model <id>      指定模型定义 id
  --session <id>    续接已有文件会话（需 session.storage: file；不传则新建）
  --trust-project   信任项目配置中的 Skill 工具、MCP 服务与模型连接设置
  -h, --help        显示帮助信息

环境变量：
  HARNESS_CONFIG、HARNESS_PROFILE、HARNESS_BASE_URL、HARNESS_MODEL、HARNESS_API_KEY、HARNESS_TRUST_PROJECT
`;

/** 解析命令行参数；解析失败或选项值为空时抛出 `HarnessError`。 */
export function parseCliArgs(argv: string[]): CliArgs {
  let config: string | undefined;
  let profile: string | undefined;
  let model: string | undefined;
  let session: string | undefined;
  let trustProject = false;
  let help: boolean;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        profile: { type: 'string' },
        model: { type: 'string' },
        session: { type: 'string' },
        'trust-project': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    });
    config = requireNonEmptyOption(values.config, '--config');
    profile = requireNonEmptyOption(values.profile, '--profile');
    model = requireNonEmptyOption(values.model, '--model');
    session = requireNonEmptyOption(values.session, '--session');
    trustProject = values['trust-project'] === true;
    help = values.help === true;
  } catch (cause) {
    if (cause instanceof HarnessError) {
      throw cause;
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new HarnessError(`命令行参数解析失败：${detail}`, {
      code: 'CLI_ARGS_INVALID',
      cause,
    });
  }
  return {
    help,
    ...(config !== undefined ? { config } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(trustProject ? { trustProject } : {}),
  };
}

function requireNonEmptyOption(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new HarnessError(`选项 ${flag} 需要非空值`, { code: 'CLI_ARGS_INVALID' });
  }
  return trimmed;
}

/** 从环境变量读取 CLI 配置；缺少必要变量时抛出 `HarnessError`。 */
export function loadConfig(env: NodeJS.ProcessEnv): CliConfig {
  const baseUrl = env.HARNESS_BASE_URL?.trim() ?? '';
  const apiKey = env.HARNESS_API_KEY?.trim() ?? '';
  const model = env.HARNESS_MODEL?.trim() ?? '';

  const missing: string[] = [];
  if (baseUrl === '') {
    missing.push('HARNESS_BASE_URL');
  }
  if (apiKey === '') {
    missing.push('HARNESS_API_KEY');
  }
  if (model === '') {
    missing.push('HARNESS_MODEL');
  }
  if (missing.length > 0) {
    throw new HarnessError(`缺少必要环境变量：${missing.join('、')}`, {
      code: 'CLI_CONFIG_MISSING',
    });
  }

  return resolvedToCliConfig(loadHarnessConfig({ env, discover: false }));
}

/** 把统一配置解析结果映射为 CLI 兼容形态。 */
function resolvedToCliConfig(config: ReturnType<typeof loadHarnessConfig>): CliConfig {
  return {
    baseUrl: config.model.baseUrl,
    apiKey: config.model.apiKey,
    model: config.model.model,
  };
}

// ---------------------------------------------------------------------------
// 工具输出渲染辅助（方案 B 调用块 + 方案 D TTY 状态行）
// ---------------------------------------------------------------------------

const MAX_TOOL_NAME_CHARS = 200;
const MAX_INPUT_LINE_CHARS = 200;
const MAX_SUCCESS_SUMMARY_CHARS = 120;
const MAX_FAILURE_SUMMARY_CHARS = 300;
const MAX_FAILURE_SUMMARY_LINES = 3;
const MAX_COMMAND_LINES = 6;
const MAX_COMMAND_CHARS = 500;
const EDIT_STRING_SNIPPET_CHARS = 80;
const STATUS_LINE_INTERVAL_MS = 200;
const DEFAULT_TERMINAL_COLUMNS = 80;
const OMISSION_MARKER_PATTERN = /…（已省略 \d+ 字符）/g;
const SENSITIVE_VALUE_PATTERN = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const SENSITIVE_KEYWORD_PATTERN = String.raw`(?:password|passwd|pwd|token|secret|api[_-]?key)`;
// 配置键允许下划线分隔的前后缀，覆盖 DB_PASSWORD、AWS_SECRET_ACCESS_KEY、MY_TOKEN_2 等环境变量写法。
const SENSITIVE_KEY_PATTERN = String.raw`(?:[A-Za-z0-9]+[_-])*${SENSITIVE_KEYWORD_PATTERN}(?:[_-][A-Za-z0-9]+)*`;
const BEARER_PATTERN = new RegExp(String.raw`(Bearer\s+)${SENSITIVE_VALUE_PATTERN}`, 'gi');
const KEY_VALUE_SECRET_PATTERN = new RegExp(
  String.raw`((?<![A-Za-z0-9_-])${SENSITIVE_KEY_PATTERN}\s*[=:]\s*)${SENSITIVE_VALUE_PATTERN}`,
  'gi',
);
const FLAG_SECRET_PATTERN = new RegExp(
  String.raw`(--?${SENSITIVE_KEYWORD_PATTERN}[=\s]+)${SENSITIVE_VALUE_PATTERN}`,
  'gi',
);
// 匹配 `-u` / `--user` 后含冒号的无空格值（如 curl -u user:pass）；不区分具体命令，
// 可能连带掩码 sort -u a:b、docker run -u 1000:1000 等同类参数，属安全侧 best-effort。
const BASIC_AUTH_PATTERN = new RegExp(
  String.raw`((?:^|\s)(?:-u|--user)(?:=|\s+))[^\s:]+:[^\s]+`,
  'gi',
);
// 仅处理 HTTP(S)/FTP(S) 等携带凭据的 URL 形式，避免误伤 ssh://git@host 等纯用户名。
const URL_USERINFO_PATTERN = /(\b(?:https?|ftps?|git\+https?):\/\/)[^\s/@]+@/gi;

function omissionMarker(omitted: number): string {
  return `…（已省略 ${omitted} 字符）`;
}

/** 把控制字符转义为 \uXXXX；只转义不截断，长度由调用方显式截断。 */
export function escapeControlChars(value: string): string {
  let escaped = '';
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f)) {
      escaped += `\\u${codePoint.toString(16).padStart(4, '0')}`;
    } else {
      escaped += char;
    }
  }
  return escaped;
}

/** best-effort 掩码常见明文凭据：保留键名与分隔符，只把值替换为 ***。 */
export function maskSensitiveText(text: string): string {
  return text
    .replace(BEARER_PATTERN, '$1***')
    .replace(KEY_VALUE_SECRET_PATTERN, '$1***')
    .replace(FLAG_SECRET_PATTERN, '$1***')
    .replace(BASIC_AUTH_PATTERN, '$1***')
    .replace(URL_USERINFO_PATTERN, '$1***@');
}

/** 截断点若落在 \uXXXX 转义序列内部，返回该序列起点；否则返回 -1。 */
function findCutEscapeStart(chars: string[], cut: number): number {
  const minStart = Math.max(0, cut - 5);
  for (let start = cut - 1; start >= minStart; start -= 1) {
    if (chars[start] !== '\\' || chars[start + 1] !== 'u') continue;
    let hexDigits = 0;
    for (let index = start + 2; index < start + 6 && index < chars.length; index += 1) {
      const digit = chars[index] ?? '';
      if (!/^[0-9a-fA-F]$/.test(digit)) break;
      hexDigits += 1;
    }
    if (hexDigits === 4 && cut > start && cut < start + 6) return start;
  }
  return -1;
}

/** 按码点截取前缀，且不切断 \uXXXX 转义序列。 */
function sliceEscapedPrefix(
  chars: string[],
  maxChars: number,
): { text: string; keptCount: number } {
  if (maxChars >= chars.length) {
    return { text: chars.join(''), keptCount: chars.length };
  }
  let cut = Math.max(0, maxChars);
  const escapeStart = findCutEscapeStart(chars, cut);
  if (escapeStart !== -1) cut = escapeStart;
  return { text: chars.slice(0, cut).join(''), keptCount: cut };
}

/** 按输出码点截断，超长时行内追加 `…（已省略 N 字符）`，省略标记不计入预算。 */
export function truncateByChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const { text: prefix, keptCount } = sliceEscapedPrefix(chars, Math.max(0, maxChars));
  return `${prefix}${omissionMarker(chars.length - keptCount)}`;
}

function charDisplayWidth(codePoint: number): number {
  // 组合字符按 0 列计；CJK 统一表意文字与全角标点按 2 列计。
  if (codePoint >= 0x0300 && codePoint <= 0x036f) return 0;
  const isWide =
    (codePoint >= 0x3000 && codePoint <= 0x303f) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f);
  return isWide ? 2 : 1;
}

/** 估算终端显示列宽，按码点遍历避免拆分代理对。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += charDisplayWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

/** 按终端列宽截断，超宽时末尾补一个裸 `…`，并先移除已有计数省略标记避免双重标记。 */
export function truncateByWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  if (displayWidth(text) <= maxCols) return text;
  const stripped = text.replace(OMISSION_MARKER_PATTERN, '');
  const budget = maxCols - 1;
  let prefix = '';
  let width = 0;
  for (const char of stripped) {
    const charWidth = charDisplayWidth(char.codePointAt(0) ?? 0);
    if (width + charWidth > budget) break;
    prefix += char;
    width += charWidth;
  }
  return `${prefix}…`;
}

/** 统一耗时格式化入口：先按未取整毫秒分档，再在档位内取整。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0.00s';
  if (ms < 1000) return `${(ms / 1000).toFixed(2)}s`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

/** 字符数格式化：按 3 位分组插入英文逗号（手工实现，保证测试确定性）。 */
export function formatCharCount(count: number): string {
  if (!Number.isFinite(count)) return '0';
  const digits = String(Math.max(0, Math.trunc(count)));
  let result = '';
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) {
      result += ',';
    }
    result += digits[index];
  }
  return result;
}

/** 思考正文转义：保留换行与制表符，其余控制字符按 \uXXXX 转义。 */
function escapeThinkingText(value: string): string {
  let escaped = '';
  for (const char of value) {
    if (char === '\n' || char === '\t') {
      escaped += char;
      continue;
    }
    escaped += escapeControlChars(char);
  }
  return escaped;
}

/** 单行字段统一清洗顺序：先掩码再转义（截断由调用方显式执行）。 */
function cleanSingleLine(value: string): string {
  return escapeControlChars(maskSensitiveText(value));
}

function toDisplayText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value) ?? String(value);
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() !== '') return line;
  }
  return undefined;
}

function buildFieldParts(fields: Array<[string, unknown]>): string[] {
  const parts: string[] = [];
  for (const [key, value] of fields) {
    if (value === undefined) continue;
    parts.push(`${key}=${cleanSingleLine(toDisplayText(value))}`);
  }
  return parts;
}

function finalizeInputLine(parts: string[]): string {
  if (parts.length === 0) return '（无参数）';
  // 组装后再掩码一次，覆盖 `password=xxx` 这类键在值外的通用键值对。
  return truncateByChars(maskSensitiveText(parts.join(' ')), MAX_INPUT_LINE_CHARS);
}

function countTextLines(text: string): number {
  if (text === '') return 0;
  let newlineCount = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) newlineCount += 1;
  }
  return text.endsWith('\n') ? newlineCount : newlineCount + 1;
}

function summarizeGenericInput(input: Record<string, unknown>): string {
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (entries.length === 0) return '（无参数）';
  const parts = entries.map(([key, value]) => {
    const cleanedKey = escapeControlChars(key);
    const cleanedValue = cleanSingleLine(toDisplayText(value));
    return `${cleanedKey}=${cleanedValue}`;
  });
  return finalizeInputLine(parts);
}

function summarizeRunShellInput(input: Record<string, unknown>): string {
  const rawCommand = toDisplayText(input.command);
  const cleanedLines = rawCommand.split(/\r?\n/).map((line) => cleanSingleLine(line));
  const keptLines: string[] = [];
  let keptChars = 0;
  let truncated = false;
  for (let index = 0; index < cleanedLines.length; index += 1) {
    if (index >= MAX_COMMAND_LINES) {
      truncated = true;
      break;
    }
    const line = cleanedLines[index] ?? '';
    const chars = Array.from(line);
    const separatorCost = index > 0 ? 1 : 0;
    const remaining = MAX_COMMAND_CHARS - keptChars - separatorCost;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (chars.length <= remaining) {
      keptLines.push(line);
      keptChars += separatorCost + chars.length;
    } else {
      const { text, keptCount } = sliceEscapedPrefix(chars, remaining);
      keptLines.push(text);
      keptChars += separatorCost + keptCount;
      truncated = true;
      break;
    }
  }
  if (keptLines.length === 0) keptLines.push('');
  const totalChars =
    cleanedLines.reduce((sum, line) => sum + Array.from(line).length, 0) +
    Math.max(0, cleanedLines.length - 1);
  const omitted = truncated ? Math.max(0, totalChars - keptChars) : 0;
  const lines = keptLines.map((line, index) => (index === 0 ? `$ ${line}` : `  ${line}`));
  if (input.cwd !== undefined) {
    const cwdText = truncateByChars(
      cleanSingleLine(toDisplayText(input.cwd)),
      MAX_INPUT_LINE_CHARS,
    );
    const lastIndex = lines.length - 1;
    const lastLine = lines[lastIndex] ?? '';
    lines[lastIndex] = lastLine.endsWith(' ') ? `${lastLine}cwd=${cwdText}` : `${lastLine} cwd=${cwdText}`;
  }
  if (truncated) lines.push(omissionMarker(omitted));
  return lines.join('\n');
}

function summarizeWriteFileInput(input: Record<string, unknown>): string {
  const parts = buildFieldParts([['path', input.path]]);
  const content = typeof input.content === 'string' ? input.content : toDisplayText(input.content);
  const lines = countTextLines(content);
  const bytes = Buffer.byteLength(content, 'utf8');
  parts.push(`content=${lines} 行/${bytes} 字节`);
  if (input.overwrite === true) parts.push('overwrite=true');
  return finalizeInputLine(parts);
}

function summarizeEditFileInput(input: Record<string, unknown>): string {
  const parts = buildFieldParts([['path', input.path]]);
  if (input.oldString !== undefined) {
    const snippet = firstNonEmptyLine(toDisplayText(input.oldString)) ?? '';
    const cleaned = truncateByChars(cleanSingleLine(snippet), EDIT_STRING_SNIPPET_CHARS);
    parts.push(`oldString="${cleaned}"`);
  }
  if (input.newString !== undefined) {
    const snippet = firstNonEmptyLine(toDisplayText(input.newString)) ?? '';
    const cleaned = truncateByChars(cleanSingleLine(snippet), EDIT_STRING_SNIPPET_CHARS);
    parts.push(`newString="${cleaned}"`);
  }
  if (input.replaceAll === true) parts.push('replaceAll=true');
  return finalizeInputLine(parts);
}

function summarizeSkillRunScriptInput(input: Record<string, unknown>): string {
  const name = cleanSingleLine(toDisplayText(input.name));
  const script = cleanSingleLine(toDisplayText(input.script));
  let line = `$ ${name}/${script}`;
  if (input.args !== undefined) {
    const args = JSON.stringify(input.args) ?? String(input.args);
    line += ` args=${cleanSingleLine(args)}`;
  }
  return truncateByChars(maskSensitiveText(line), MAX_INPUT_LINE_CHARS);
}

/** 按工具生成多行入参摘要（未加调用块的 4 空格缩进；续行自带 2 空格）。 */
export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'run_shell':
      return summarizeRunShellInput(input);
    case 'read_file':
      return finalizeInputLine(
        buildFieldParts([
          ['path', input.path],
          ['offset', input.offset],
          ['limit', input.limit],
        ]),
      );
    case 'write_file':
      return summarizeWriteFileInput(input);
    case 'edit_file':
      return summarizeEditFileInput(input);
    case 'delete_file':
      return finalizeInputLine(buildFieldParts([['path', input.path]]));
    case 'skill__use':
      return finalizeInputLine(buildFieldParts([['name', input.name]]));
    case 'skill__read_file':
      return finalizeInputLine(
        buildFieldParts([
          ['name', input.name],
          ['path', input.path],
          ['offset', input.offset],
          ['limit', input.limit],
        ]),
      );
    case 'skill__run_script':
      return summarizeSkillRunScriptInput(input);
    default:
      return summarizeGenericInput(input);
  }
}

function tryParseJsonObject(content: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 非 JSON 结果走通用首行摘要回退。
  }
  return undefined;
}

function summarizeFirstLine(content: string, maxChars: number): string {
  const line = firstNonEmptyLine(content);
  if (line === undefined) return '（无输出）';
  return truncateByChars(cleanSingleLine(line), maxChars);
}

function summarizeFailure(content: string): string {
  const cleanedLines = content
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => cleanSingleLine(line));
  if (cleanedLines.length === 0) return '（无输出）';
  let remaining = MAX_FAILURE_SUMMARY_CHARS;
  const keptLines: string[] = [];
  let omitted = 0;
  for (let index = 0; index < cleanedLines.length; index += 1) {
    const line = cleanedLines[index] ?? '';
    const chars = Array.from(line);
    if (index >= MAX_FAILURE_SUMMARY_LINES || remaining <= 0) {
      omitted += chars.length;
      continue;
    }
    const separatorCost = keptLines.length > 0 ? 1 : 0;
    const available = remaining - separatorCost;
    if (available <= 0) {
      omitted += chars.length;
      continue;
    }
    if (chars.length <= available) {
      keptLines.push(line);
      remaining -= separatorCost + chars.length;
    } else {
      const { text, keptCount } = sliceEscapedPrefix(chars, available);
      keptLines.push(text);
      omitted += chars.length - keptCount;
      remaining = 0;
    }
  }
  if (keptLines.length === 0) return omissionMarker(omitted);
  if (omitted > 0) {
    const lastIndex = keptLines.length - 1;
    keptLines[lastIndex] = `${keptLines[lastIndex] ?? ''}${omissionMarker(omitted)}`;
  }
  return keptLines.join('\n');
}

function summarizeReadFileResult(content: string): string {
  if (content === '') return '空文件（0 行）';
  const lines = content.split(/\r?\n/);
  while (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const lastLine = lines[lines.length - 1] ?? '';
  const truncated = lastLine.startsWith('[truncated:');
  if (truncated) lines.pop();
  let firstLineNo: number | undefined;
  let lastLineNo: number | undefined;
  for (const line of lines) {
    const match = /^\s*(\d+)\t/.exec(line);
    if (match === null) continue;
    const lineNo = Number(match[1]);
    if (!Number.isFinite(lineNo)) continue;
    if (firstLineNo === undefined) firstLineNo = lineNo;
    lastLineNo = lineNo;
  }
  if (firstLineNo !== undefined && lastLineNo !== undefined) {
    const range = firstLineNo === lastLineNo ? `第 ${lastLineNo} 行` : `第 ${firstLineNo}–${lastLineNo} 行`;
    return truncated ? `${range}（已截断）` : range;
  }
  if (truncated) return '无内容（已截断）';
  return summarizeFirstLine(content, MAX_SUCCESS_SUMMARY_CHARS);
}

function summarizeWriteFileResult(content: string): string {
  const parsed = tryParseJsonObject(content);
  if (
    parsed !== undefined &&
    typeof parsed.lines === 'number' &&
    typeof parsed.bytes === 'number' &&
    typeof parsed.created === 'boolean'
  ) {
    const prefix = parsed.created ? '新建并写入' : '写入';
    return truncateByChars(
      `${prefix} ${parsed.lines} 行（${parsed.bytes} 字节）`,
      MAX_SUCCESS_SUMMARY_CHARS,
    );
  }
  return summarizeFirstLine(content, MAX_SUCCESS_SUMMARY_CHARS);
}

function summarizeEditFileResult(content: string): string {
  const parsed = tryParseJsonObject(content);
  if (
    parsed !== undefined &&
    typeof parsed.replacements === 'number' &&
    Array.isArray(parsed.lines) &&
    parsed.lines.every((line) => typeof line === 'number')
  ) {
    const lineNumbers = parsed.lines as number[];
    let summary = `替换 ${parsed.replacements} 处`;
    if (lineNumbers.length > 0) {
      const shown = lineNumbers.slice(0, 3).join('、');
      summary += `（第 ${shown} 行）`;
      if (lineNumbers.length > 3) {
        summary += `…（共 ${lineNumbers.length} 行）`;
      }
    }
    return truncateByChars(summary, MAX_SUCCESS_SUMMARY_CHARS);
  }
  return summarizeFirstLine(content, MAX_SUCCESS_SUMMARY_CHARS);
}

function summarizeDeleteFileResult(content: string): string {
  const parsed = tryParseJsonObject(content);
  if (parsed !== undefined && typeof parsed.path === 'string') {
    return truncateByChars(
      `已删除 ${cleanSingleLine(parsed.path)}`,
      MAX_SUCCESS_SUMMARY_CHARS,
    );
  }
  return summarizeFirstLine(content, MAX_SUCCESS_SUMMARY_CHARS);
}

/** 按工具生成结果或失败摘要；失败时返回最多 3 行，首行由渲染层加 `! ` 前缀。 */
export function summarizeToolResult(name: string, result: ToolResult): string {
  if (result.isError) return summarizeFailure(result.content);
  switch (name) {
    case 'read_file':
    case 'skill__read_file':
      return summarizeReadFileResult(result.content);
    case 'write_file':
      return summarizeWriteFileResult(result.content);
    case 'edit_file':
      return summarizeEditFileResult(result.content);
    case 'delete_file':
      return summarizeDeleteFileResult(result.content);
    default:
      return summarizeFirstLine(result.content, MAX_SUCCESS_SUMMARY_CHARS);
  }
}

/** 判断是否启用 TTY 实时状态行：stderr 为 TTY、非 dumb 终端且不在 CI 中。 */
export function shouldEnableStatusLine(
  writer: TextWriter,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (writer.isTTY !== true) return false;
  if (env.TERM === 'dumb') return false;
  const ci = env.CI;
  if (ci !== undefined && ci !== '' && ci !== '0' && ci.toLowerCase() !== 'false') {
    return false;
  }
  return true;
}

// 按 writer 记录光标隐藏状态：StatusLine 与进程退出兜底共同读写，不同 writer 互不影响。
const hiddenCursorWriters = new WeakSet<TextWriter>();

function hideCursor(writer: TextWriter): void {
  if (hiddenCursorWriters.has(writer)) return;
  writer.write('\x1b[?25l');
  hiddenCursorWriters.add(writer);
}

function showCursor(writer: TextWriter): void {
  if (!hiddenCursorWriters.has(writer)) return;
  writer.write('\x1b[?25h');
  hiddenCursorWriters.delete(writer);
}

/** 生成进程退出时的光标恢复兜底回调；光标已恢复时不再重复写出。 */
export function createCursorExitHandler(writer: TextWriter): () => void {
  return () => {
    showCursor(writer);
  };
}

type IntervalScheduler = (callback: () => void, ms: number) => unknown;
type IntervalClearer = (handle: unknown) => void;

function buildStatusLineText(
  toolName: string,
  inputSummary: string,
  elapsedMs: number,
  columns: number | undefined,
): string {
  const line = `… ${toolName} 执行中 ${formatDuration(elapsedMs)}  ${inputSummary}`;
  const maxCols = columns !== undefined && columns > 0 ? columns : DEFAULT_TERMINAL_COLUMNS;
  return truncateByWidth(line, maxCols);
}

/** TTY 单行动态状态行：立即渲染、定时刷新耗时、结束时清行并恢复光标。 */
class StatusLine {
  private readonly writer: TextWriter;
  private readonly enabled: boolean;
  private readonly clock: () => number;
  private readonly schedule: IntervalScheduler;
  private readonly cancel: IntervalClearer;
  private timer: unknown;
  private active = false;
  private rendered = false;
  private toolName = '';
  private inputSummary = '';
  private startTime = 0;

  constructor(
    writer: TextWriter,
    env: NodeJS.ProcessEnv,
    clock: () => number,
    schedule: IntervalScheduler,
    cancel: IntervalClearer,
  ) {
    this.writer = writer;
    this.enabled = shouldEnableStatusLine(writer, env);
    this.clock = clock;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  start(call: ToolCall, startTime: number): void {
    if (!this.enabled) return;
    if (this.active) this.stop();
    // 参数摘要与工具名在 start 时固定，定时刷新只重算耗时与列宽截断。
    this.toolName = truncateByChars(escapeControlChars(call.name), MAX_TOOL_NAME_CHARS);
    this.inputSummary = summarizeToolInput(call.name, call.input).replace(/\n/g, ' ');
    this.startTime = startTime;
    this.active = true;
    this.rendered = false;
    this.render();
    this.timer = this.schedule(() => {
      if (!this.active) return;
      this.render();
    }, STATUS_LINE_INTERVAL_MS);
  }

  stop(): void {
    if (!this.enabled || !this.active) return;
    this.active = false;
    if (this.timer !== undefined) {
      this.cancel(this.timer);
      this.timer = undefined;
    }
    if (this.rendered) {
      this.writer.write('\r\x1b[2K');
      showCursor(this.writer);
      this.rendered = false;
    }
    this.toolName = '';
    this.inputSummary = '';
  }

  dispose(): void {
    this.stop();
  }

  private render(): void {
    if (!this.active) return;
    const elapsed = this.clock() - this.startTime;
    const line = buildStatusLineText(
      this.toolName,
      this.inputSummary,
      elapsed,
      this.writer.columns,
    );
    hideCursor(this.writer);
    this.writer.write(`\r\x1b[2K${line}`);
    this.rendered = true;
  }
}

/** TTY 思考动态行：显示实时字数与耗时，结束时清行并恢复光标。 */
class ThinkingLine {
  private readonly writer: TextWriter;
  private readonly enabled: boolean;
  private readonly clock: () => number;
  private readonly schedule: IntervalScheduler;
  private readonly cancel: IntervalClearer;
  private timer: unknown;
  private active = false;
  private rendered = false;
  private startTime = 0;
  private chars = 0;

  constructor(
    writer: TextWriter,
    env: NodeJS.ProcessEnv,
    clock: () => number,
    schedule: IntervalScheduler,
    cancel: IntervalClearer,
  ) {
    this.writer = writer;
    this.enabled = shouldEnableStatusLine(writer, env);
    this.clock = clock;
    this.schedule = schedule;
    this.cancel = cancel;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  update(chars: number): void {
    this.chars = chars;
  }

  start(startTime: number): void {
    if (!this.enabled) return;
    if (this.active) this.stop();
    this.startTime = startTime;
    this.active = true;
    this.rendered = false;
    this.render();
    this.timer = this.schedule(() => {
      if (!this.active) return;
      this.render();
    }, STATUS_LINE_INTERVAL_MS);
  }

  stop(): void {
    if (!this.enabled || !this.active) return;
    this.active = false;
    if (this.timer !== undefined) {
      this.cancel(this.timer);
      this.timer = undefined;
    }
    if (this.rendered) {
      this.writer.write('\r\x1b[2K');
      showCursor(this.writer);
      this.rendered = false;
    }
    this.chars = 0;
  }

  private render(): void {
    if (!this.active) return;
    const elapsed = this.clock() - this.startTime;
    const line = `… 思考中 ${formatCharCount(this.chars)} 字 · ${formatDuration(elapsed)}`;
    const maxCols =
      this.writer.columns !== undefined && this.writer.columns > 0
        ? this.writer.columns
        : DEFAULT_TERMINAL_COLUMNS;
    hideCursor(this.writer);
    this.writer.write(`\r\x1b[2K${truncateByWidth(line, maxCols)}`);
    this.rendered = true;
  }
}

const defaultClock = (): number => performance.now();
const defaultSchedule: IntervalScheduler = (callback, ms) => setInterval(callback, ms);
const defaultCancel: IntervalClearer = (handle) => clearInterval(handle as NodeJS.Timeout);

export interface StreamTurnOptions {
  /** 单调时钟，默认 performance.now。 */
  clock?: () => number;
  /** 状态行刷新定时器，默认全局 setInterval。 */
  setInterval?: (callback: () => void, ms: number) => unknown;
  /** 清除状态行刷新定时器，默认全局 clearInterval。 */
  clearInterval?: (handle: unknown) => void;
  /** 状态行启用判定读取的环境变量，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 思考展示档位，默认 summary。 */
  thinkingShow?: 'off' | 'summary' | 'full';
  /** 思考是否持久化（影响摘要行提示文案），默认 true。 */
  thinkingPersist?: boolean;
  /** 思考回调缓存截断字节上限，默认 262144。 */
  thinkingMaxBytes?: number;
  /** step 收尾回调（与 show 档位解耦）；仅收到过思考的 step 触发一次。 */
  onThinkingComplete?: (record: {
    step: number;
    text: string;
    durationMs: number;
    truncated: boolean;
  }) => void;
}

/**
 * 执行一轮对话并渲染事件流：
 * 文本流式写入 stdout，step 头、工具调用块、动态状态行与错误写入 stderr。
 * 运行错误在这里转成 stderr 输出，便于 REPL 继续处理后续输入。
 */
export async function streamTurn(
  agent: Agent,
  input: string,
  writers: CliWriters,
  signal?: AbortSignal,
  options: StreamTurnOptions = {},
): Promise<void> {
  const clock = options.clock ?? defaultClock;
  const schedule = options.setInterval ?? defaultSchedule;
  const cancel = options.clearInterval ?? defaultCancel;
  const env = options.env ?? process.env;
  const statusLine = new StatusLine(writers.stderr, env, clock, schedule, cancel);
  const thinkingShow = options.thinkingShow ?? 'summary';
  const thinkingPersist = options.thinkingPersist ?? true;
  const thinkingMaxBytes = options.thinkingMaxBytes ?? 262_144;
  const tty = shouldEnableStatusLine(writers.stderr, env);

  let currentStep: number | undefined;
  let stepHeaderPrinted = false;
  let callIndex = 0;
  let hasPrintedBlock = false;
  let pendingLineBreak = false;
  // 仅用于按 call.id 配对计算耗时；状态行渲染仍假设工具串行执行，并行支持需单独扩展。
  const activeCalls = new Map<string, { startTime: number }>();

  // step 内思考展示与回调状态
  let thinkingHad = false;
  let thinkingChars = 0;
  let thinkingText = '';
  let thinkingStartedAt: number | undefined;
  let thinkingEndedAt: number | undefined;
  let thinkingDisplayFinalized = false;
  let thinkingFullStarted = false;
  let thinkingFullEndsWithNewline = false;
  let thinkingCallbackFired = false;
  let thinkingLine: ThinkingLine | undefined;

  const resetThinkingState = (): void => {
    thinkingLine?.stop();
    thinkingLine = undefined;
    thinkingHad = false;
    thinkingChars = 0;
    thinkingText = '';
    thinkingStartedAt = undefined;
    thinkingEndedAt = undefined;
    thinkingDisplayFinalized = false;
    thinkingFullStarted = false;
    thinkingFullEndsWithNewline = false;
    thinkingCallbackFired = false;
  };

  const thinkingDurationMs = (): number =>
    thinkingStartedAt === undefined
      ? 0
      : Math.max(0, Math.round((thinkingEndedAt ?? thinkingStartedAt) - thinkingStartedAt));

  // 思考展示收尾：清动态行 / 补 ANSI 复位与换行 / 输出摘要行或结束标记；幂等。
  const finalizeThinkingDisplay = (): void => {
    if (thinkingDisplayFinalized) return;
    thinkingDisplayFinalized = true;
    if (!thinkingHad) return;
    if (thinkingShow === 'summary') {
      thinkingLine?.stop();
      thinkingLine = undefined;
      const hint = thinkingPersist ? '（/thinking 查看全文）' : '（未持久化）';
      writers.stderr.write(
        `[思考] ${formatCharCount(thinkingChars)} 字 / ${formatDuration(thinkingDurationMs())}${hint}\n`,
      );
    } else if (thinkingShow === 'full') {
      if (!thinkingFullEndsWithNewline) writers.stderr.write('\n');
      if (tty) writers.stderr.write('\x1b[0m');
      writers.stderr.write('── /思考 ──\n');
      thinkingFullStarted = false;
    }
  };

  const emitThinkingComplete = (): void => {
    if (thinkingCallbackFired || !thinkingHad) return;
    thinkingCallbackFired = true;
    if (options.onThinkingComplete === undefined) return;
    let text = thinkingText;
    let truncated = false;
    if (Buffer.byteLength(text, 'utf8') > thinkingMaxBytes) {
      text = sliceUtf8Prefix(Buffer.from(text, 'utf8'), thinkingMaxBytes).toString('utf8');
      truncated = true;
    }
    options.onThinkingComplete({
      step: currentStep ?? 0,
      text,
      durationMs: thinkingDurationMs(),
      truncated,
    });
  };

  const flushPendingLineBreak = (): void => {
    if (!pendingLineBreak) return;
    writers.stdout.write('\n');
    pendingLineBreak = false;
  };

  const resetStep = (): void => {
    currentStep = undefined;
    stepHeaderPrinted = false;
    callIndex = 0;
  };

  const ensureStepHeader = (): void => {
    if (currentStep === undefined || stepHeaderPrinted) return;
    flushPendingLineBreak();
    if (hasPrintedBlock) writers.stderr.write('\n');
    writers.stderr.write(`── Step ${currentStep} ──\n`);
    stepHeaderPrinted = true;
    hasPrintedBlock = true;
  };

  const writeCallBlock = (
    call: ToolCall,
    result: ToolResult,
    durationMs: number | undefined,
  ): void => {
    flushPendingLineBreak();
    callIndex += 1;
    const toolName = truncateByChars(escapeControlChars(call.name), MAX_TOOL_NAME_CHARS);
    const stateText = result.isError ? '失败' : '完成';
    const durationText = durationMs !== undefined ? ` ${formatDuration(durationMs)}` : '';
    const lines: string[] = [`[${callIndex}] ${toolName} ${stateText}${durationText}`];
    for (const line of summarizeToolInput(call.name, call.input).split('\n')) {
      lines.push(`    ${line}`);
    }
    const resultLines = summarizeToolResult(call.name, result).split('\n');
    resultLines.forEach((line, index) => {
      if (!result.isError) {
        lines.push(`    → ${line}`);
      } else if (index === 0) {
        lines.push(`    ! ${line}`);
      } else {
        lines.push(`      ${line}`);
      }
    });
    writers.stderr.write(`${lines.join('\n')}\n`);
    hasPrintedBlock = true;
  };

  try {
    for await (const event of agent.run(input, signal !== undefined ? { signal } : undefined)) {
      if (event.type === 'reasoning_delta') {
        if (event.text === '') continue;
        const now = clock();
        if (!thinkingHad) {
          thinkingHad = true;
          thinkingStartedAt = now;
        }
        thinkingEndedAt = now;
        thinkingChars += [...event.text].length;
        thinkingText += event.text;
        if (!thinkingDisplayFinalized) {
          if (thinkingShow === 'summary') {
            if (tty) {
              if (thinkingLine === undefined) {
                thinkingLine = new ThinkingLine(writers.stderr, env, clock, schedule, cancel);
                thinkingLine.update(thinkingChars);
                thinkingLine.start(thinkingStartedAt ?? now);
              } else {
                thinkingLine.update(thinkingChars);
              }
            }
          } else if (thinkingShow === 'full') {
            if (!thinkingFullStarted) {
              thinkingFullStarted = true;
              writers.stderr.write('── 思考 ──\n');
              if (tty) writers.stderr.write('\x1b[2m');
            }
            const escaped = escapeThinkingText(event.text);
            if (escaped !== '') {
              writers.stderr.write(escaped);
              thinkingFullEndsWithNewline = escaped.endsWith('\n');
            }
          }
        }
      } else if (event.type === 'text_delta') {
        if (event.text === '') continue;
        finalizeThinkingDisplay();
        writers.stdout.write(event.text);
        pendingLineBreak = !event.text.endsWith('\n');
      } else if (event.type === 'step_start') {
        resetStep();
        resetThinkingState();
        currentStep = event.step;
      } else if (event.type === 'tool_start') {
        finalizeThinkingDisplay();
        ensureStepHeader();
        flushPendingLineBreak();
        const startTime = clock();
        activeCalls.set(event.call.id, { startTime });
        statusLine.start(event.call, startTime);
      } else if (event.type === 'tool_end') {
        statusLine.stop();
        ensureStepHeader();
        const active = activeCalls.get(event.call.id);
        let durationMs: number | undefined;
        if (active !== undefined) {
          activeCalls.delete(event.call.id);
          durationMs = clock() - active.startTime;
        }
        writeCallBlock(event.call, event.result, durationMs);
      } else if (event.type === 'step_end') {
        statusLine.stop();
        finalizeThinkingDisplay();
        emitThinkingComplete();
        resetStep();
      } else if (event.type === 'run_end') {
        statusLine.stop();
        finalizeThinkingDisplay();
        emitThinkingComplete();
        resetStep();
        if (event.reason === 'max_steps') {
          flushPendingLineBreak();
          writers.stderr.write('[agent] 已达到最大步数，提前停止\n');
        } else if (event.reason === 'max_tokens') {
          flushPendingLineBreak();
          writers.stderr.write(
            '[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）\n',
          );
        } else if (event.reason === 'empty_output') {
          flushPendingLineBreak();
          writers.stderr.write(
            '[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话\n',
          );
        }
      }
    }
  } catch (error) {
    // 先清动态行再补换行：顺序反过来会把光标移到新行，导致状态行残留。
    statusLine.dispose();
    finalizeThinkingDisplay();
    emitThinkingComplete();
    activeCalls.clear();
    flushPendingLineBreak();
    if (error instanceof Error && error.name === 'AbortError') {
      writers.stderr.write('[error] 操作已取消\n');
    } else {
      writers.stderr.write(`[error] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  } finally {
    statusLine.dispose();
    thinkingLine?.stop();
    thinkingLine = undefined;
    finalizeThinkingDisplay();
    emitThinkingComplete();
    activeCalls.clear();
    flushPendingLineBreak();
  }
}

/** 拆出行尾连续反斜杠：content 为反斜杠之前的部分，count 为行尾反斜杠个数。 */
function splitTrailingBackslashes(raw: string): { content: string; count: number } {
  const trimmed = raw.trimEnd();
  let count = 0;
  let index = trimmed.length - 1;
  while (index >= 0 && trimmed[index] === '\\') {
    count += 1;
    index -= 1;
  }
  return { content: trimmed.slice(0, index + 1), count };
}

/** 行尾奇数个反斜杠时最后一个作为续行标记，偶数个为字面反斜杠转义。 */
function isContinuationLine(raw: string): boolean {
  return splitTrailingBackslashes(raw).count % 2 === 1;
}

/** 处理行尾转义：`\\` 表示字面反斜杠；奇数个时去掉续行标记并保留成对转义的单个反斜杠。 */
function unescapeTrailingBackslashes(raw: string): string {
  const { content, count } = splitTrailingBackslashes(raw);
  if (count === 0) {
    return raw;
  }
  return `${content}${'\\'.repeat(Math.floor(count / 2))}`;
}

export interface ComposeMessagesOptions {
  /** 是否启用行尾反斜杠续行；管道等非交互输入应设为 false，避免破坏逐行语义。 */
  continuation?: boolean;
}

/**
 * 把逐行输入合并为完整消息：行尾奇数个反斜杠时最后一个作为续行标记，去掉标记后用换行拼接后续行；
 * 行尾 `\\` 转义为字面单个反斜杠，偶数个反斜杠不触发续行。保留各行缩进；
 * 遇到不以续行标记结尾的行即构成一条消息。输入流结束仍有未完成的续行时一并提交。
 * continuation 为 false 时逐行 trim 后直接发送，不合并续行也不处理转义。
 */
export async function* composeMessages(
  lines: AsyncIterable<string>,
  options: ComposeMessagesOptions = {},
): AsyncGenerator<string> {
  if (options.continuation === false) {
    for await (const raw of lines) {
      const line = raw.trim();
      if (line !== '') {
        yield line;
      }
    }
    return;
  }

  let pending: string[] = [];
  for await (const raw of lines) {
    if (isContinuationLine(raw)) {
      pending.push(unescapeTrailingBackslashes(raw));
      continue;
    }
    pending.push(unescapeTrailingBackslashes(raw));
    const message = pending.join('\n');
    pending = [];
    if (message.trim() !== '') {
      yield message;
    }
  }
  const rest = pending.join('\n');
  if (rest.trim() !== '') {
    yield rest;
  }
}

export interface RunReplOptions {
  /** 当前轮次的 AbortController 变化时回调；回合结束时回调 undefined。 */
  onTurnController?: (controller: AbortController | undefined) => void;
  /** 是否启用行尾反斜杠续行；默认 true，CLI 管道输入传 false。 */
  continuation?: boolean;
  /** 思考展示档位，透传给 streamTurn。 */
  thinkingShow?: 'off' | 'summary' | 'full';
  /** 思考是否持久化，透传给 streamTurn。 */
  thinkingPersist?: boolean;
  /** 思考回调缓存截断字节上限，透传给 streamTurn。 */
  thinkingMaxBytes?: number;
}

interface ThinkingViewRecord {
  step: number;
  text: string;
  durationMs: number;
  truncated?: boolean;
}

function writeThinkingView(
  agent: Agent,
  writers: CliWriters,
  cached: ThinkingViewRecord | undefined,
): void {
  const sessionRecord = agent.session.thinking.at(-1);
  const record: ThinkingViewRecord | undefined =
    sessionRecord !== undefined && sessionRecord.text !== ''
      ? sessionRecord
      : cached !== undefined && cached.text !== ''
        ? cached
        : undefined;
  if (record === undefined) {
    writers.stderr.write('暂无思考记录\n');
    return;
  }
  const chars = [...record.text].length;
  const truncatedSuffix =
    record.truncated === true ? '（已按 agent.thinking.maxBytes 截断）' : '';
  writers.stderr.write(
    `── 思考（Step ${record.step} · ${formatCharCount(chars)} 字 · ${formatDuration(record.durationMs)}）${truncatedSuffix}──\n`,
  );
  writers.stderr.write(escapeThinkingText(record.text));
  if (!record.text.endsWith('\n')) writers.stderr.write('\n');
  writers.stderr.write('── /思考 ──\n');
}

/** 生成 REPL 提示文案；交互模式额外提示续行方式。 */
export function buildReplHints(interactive: boolean): string {
  return interactive
    ? '输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考，行尾加 \\ 可续行'
    : '输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考';
}

/** 交互式 REPL 循环：读取输入（交互终端下行尾 `\` 可续行为多行消息，`\\` 转义字面反斜杠），处理 `/exit`、`/clear` 与 `/thinking`。 */
export async function runRepl(
  agent: Agent,
  writers: CliWriters,
  lines: AsyncIterable<string>,
  options: RunReplOptions = {},
): Promise<void> {
  const continuation = options.continuation ?? true;
  let lastThinking: ThinkingViewRecord | undefined;
  for await (const line of composeMessages(lines, { continuation })) {
    const command = line.trim();
    if (command === '/exit') {
      return;
    }
    if (command === '/clear') {
      agent.session.clear();
      lastThinking = undefined;
      writers.stderr.write('会话已清空\n');
      continue;
    }
    if (command === '/thinking') {
      writeThinkingView(agent, writers, lastThinking);
      continue;
    }
    const controller = new AbortController();
    options.onTurnController?.(controller);
    try {
      await streamTurn(agent, line, writers, controller.signal, {
        ...(options.thinkingShow !== undefined ? { thinkingShow: options.thinkingShow } : {}),
        ...(options.thinkingPersist !== undefined ? { thinkingPersist: options.thinkingPersist } : {}),
        ...(options.thinkingMaxBytes !== undefined
          ? { thinkingMaxBytes: options.thinkingMaxBytes }
          : {}),
        onThinkingComplete: (record) => {
          lastThinking = record;
        },
      });
    } finally {
      options.onTurnController?.(undefined);
    }
  }
}

async function main(): Promise<void> {
  const writers: CliWriters = { stdout: process.stdout, stderr: process.stderr };
  // 进程退出兜底：SIGTERM、未捕获异常等未走到 dispose() 的路径也能恢复光标。
  process.on('exit', createCursorExitHandler(writers.stderr));

  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writers.stderr.write(`${message}\n${CLI_USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    writers.stdout.write(CLI_USAGE);
    return;
  }

  let config: ResolvedConfig;
  let runtime: HarnessRuntime;
  try {
    config = loadHarnessConfig({
      ...(args.config !== undefined ? { configPath: args.config } : {}),
      ...(args.profile !== undefined ? { profile: args.profile } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.trustProject !== undefined ? { trustProject: args.trustProject } : {}),
    });
    if (args.session !== undefined && config.session.storage !== 'file') {
      throw new HarnessError('--session 仅支持续接持久化会话：请将 session.storage 设为 file', {
        code: 'CLI_ARGS_INVALID',
      });
    }
    for (const warning of config.warnings) {
      writers.stderr.write(`[config] ${warning.message}\n`);
    }
    runtime = await createHarnessFromConfig(
      config,
      args.session !== undefined ? { sessionId: args.session } : {},
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writers.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return;
  }

  const interactive = process.stdin.isTTY === true;
  const profileHint = config.profile !== undefined ? `，profile：${config.profile}` : '';
  const sessionHint =
    args.session !== undefined
      ? `会话：${runtime.session.id}（已载入 ${runtime.session.messages.length} 条消息）`
      : `会话：${runtime.session.id}`;
  const replHints = buildReplHints(interactive);
  writers.stderr.write(
    `模型：${config.model.model}${profileHint}，${sessionHint}（${replHints}）\n`,
  );

  // 提示符与输入回显走 stderr，stdout 只保留模型输出的文本，便于通过管道使用。
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: interactive,
  });
  let rlClosed = false;
  rl.on('close', () => {
    rlClosed = true;
  });

  let turnController: AbortController | undefined;
  const handleInterrupt = (): void => {
    if (turnController !== undefined) {
      turnController.abort();
      return;
    }
    rl.close();
  };
  const handleTerminate = (): void => {
    turnController?.abort();
    rl.close();
  };
  rl.on('SIGINT', handleInterrupt);
  process.on('SIGINT', handleInterrupt);
  process.once('SIGTERM', handleTerminate);
  try {
    rl.setPrompt('> ');
    rl.prompt();
    await runRepl(
      runtime.agent,
      writers,
      (async function* () {
        for await (const line of rl) {
          yield line;
          // 管道输入时 stdin 可能在上一轮处理期间已关闭，此时再 prompt 会抛 ERR_USE_AFTER_CLOSE。
          if (!rlClosed) {
            // 仅交互终端展示续行提示符；管道输入逐行处理，不进入续行状态。
            rl.setPrompt(interactive && isContinuationLine(line) ? '... ' : '> ');
            rl.prompt();
          }
        }
      })(),
      {
        continuation: interactive,
        thinkingShow: config.agent.thinking.show,
        thinkingPersist: config.agent.thinking.persist,
        thinkingMaxBytes: config.agent.thinking.maxBytes,
        onTurnController: (controller) => {
          turnController = controller;
        },
      },
    );
  } finally {
    process.off('SIGINT', handleInterrupt);
    process.off('SIGTERM', handleTerminate);
    rl.removeListener('SIGINT', handleInterrupt);
    rl.close();
    await runtime.close();
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  await main();
}
