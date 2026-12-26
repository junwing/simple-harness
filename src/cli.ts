#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { Agent } from './agent.ts';
import { loadHarnessConfig } from './config/index.ts';
import type { ResolvedConfig } from './config/index.ts';
import { HarnessError } from './errors.ts';
import { createHarnessFromConfig } from './runtime/bootstrap.ts';
import type { HarnessRuntime } from './runtime/bootstrap.ts';

export interface CliConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface TextWriter {
  write(chunk: string): unknown;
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

const MAX_LOG_FIELD_CHARS = 200;

/** 清洗写入 stderr 的模型可控字段：转义控制字符并限制长度，避免伪造日志行或注入 ANSI 序列。 */
function sanitizeLogField(value: string): string {
  let sanitized = '';
  let count = 0;
  for (const char of value) {
    if (count >= MAX_LOG_FIELD_CHARS) {
      sanitized += '…';
      break;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f)) {
      sanitized += `\\u${codePoint.toString(16).padStart(4, '0')}`;
    } else {
      sanitized += char;
    }
    count += 1;
  }
  return sanitized;
}

/**
 * 执行一轮对话并渲染事件流：
 * 文本流式写入 stdout，工具调用、状态与错误写入 stderr。
 * 运行错误在这里转成 stderr 输出，便于 REPL 继续处理后续输入。
 */
export async function streamTurn(
  agent: Agent,
  input: string,
  writers: CliWriters,
  signal?: AbortSignal,
): Promise<void> {
  let wroteText = false;
  try {
    for await (const event of agent.run(input, signal !== undefined ? { signal } : undefined)) {
      if (event.type === 'text_delta') {
        writers.stdout.write(event.text);
        wroteText = true;
      } else if (event.type === 'tool_start') {
        const toolName = sanitizeLogField(event.call.name);
        const filePath = event.call.name === 'read_file' ? event.call.input.path : undefined;
        const target =
          typeof filePath === 'string' && filePath !== ''
            ? ` ${sanitizeLogField(filePath)}`
            : '';
        writers.stderr.write(`[tool] ${toolName} 开始${target}\n`);
      } else if (event.type === 'tool_end') {
        writers.stderr.write(
          `[tool] ${sanitizeLogField(event.call.name)} ${event.result.isError ? '失败' : '完成'}\n`,
        );
      } else if (event.type === 'run_end' && event.reason === 'max_steps') {
        writers.stderr.write('[agent] 已达到最大步数，提前停止\n');
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      writers.stderr.write('[error] 操作已取消\n');
    } else {
      writers.stderr.write(`[error] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  } finally {
    if (wroteText) {
      writers.stdout.write('\n');
    }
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
}

/** 交互式 REPL 循环：读取输入（交互终端下行尾 `\` 可续行为多行消息，`\\` 转义字面反斜杠），处理 `/exit` 与 `/clear`。 */
export async function runRepl(
  agent: Agent,
  writers: CliWriters,
  lines: AsyncIterable<string>,
  options: RunReplOptions = {},
): Promise<void> {
  const continuation = options.continuation ?? true;
  for await (const line of composeMessages(lines, { continuation })) {
    const command = line.trim();
    if (command === '/exit') {
      return;
    }
    if (command === '/clear') {
      agent.session.clear();
      writers.stderr.write('会话已清空\n');
      continue;
    }
    const controller = new AbortController();
    options.onTurnController?.(controller);
    try {
      await streamTurn(agent, line, writers, controller.signal);
    } finally {
      options.onTurnController?.(undefined);
    }
  }
}

async function main(): Promise<void> {
  const writers: CliWriters = { stdout: process.stdout, stderr: process.stderr };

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
  const replHints = interactive
    ? '输入 /exit 退出，/clear 清空会话，行尾加 \\ 可续行'
    : '输入 /exit 退出，/clear 清空会话';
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
