import { MAX_ERROR_MESSAGE_CHARS, MAX_LOG_FIELD_CHARS, sanitizeField } from './sanitize.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export type LogFields = Record<string, unknown>;

/** 禁止进入日志的敏感字段名（防御性拦截，调用方也不应传入）。 */
const DENIED_FIELDS = new Set([
  'password',
  'cookie',
  'cookies',
  'authorization',
  'apikey',
  'apiKey',
  'secret',
  'token',
  'csrf',
  'prompt',
  'input',
  'content',
  'headers',
  'setCookie',
  'set-cookie',
]);

export interface LoggerOptions {
  level?: LogLevel;
  sink?: (line: string) => void;
}

/** 结构化 JSON 行日志，默认输出到 stdout；字段经过清洗与长度限制。 */
export class Logger {
  readonly level: LogLevel;
  private readonly sink: (line: string) => void;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.sink = options.sink ?? ((line) => { process.stdout.write(`${line}\n`); });
  }

  debug(event: string, fields: LogFields = {}): void {
    this.log('debug', event, fields);
  }

  info(event: string, fields: LogFields = {}): void {
    this.log('info', event, fields);
  }

  warn(event: string, fields: LogFields = {}): void {
    this.log('warn', event, fields);
  }

  error(event: string, fields: LogFields = {}): void {
    this.log('error', event, fields);
  }

  log(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) {
      return;
    }
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      event: sanitizeField(event),
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || DENIED_FIELDS.has(key)) {
        continue;
      }
      record[key] = normalizeValue(key, value);
    }
    this.sink(JSON.stringify(record));
  }
}

function normalizeValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const max = key === 'message' ? MAX_ERROR_MESSAGE_CHARS : MAX_LOG_FIELD_CHARS;
    return sanitizeField(value, max);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  return sanitizeField(String(value));
}
