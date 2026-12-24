import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HarnessError } from '../errors.ts';
import { errorMessage, extractJsonRpcResult, isRecord } from './protocol.ts';
import type { McpTransport } from './types.ts';

export interface StdioTransportOptions {
  command: string;
  args: string[];
  /** 追加到进程环境变量上的键值对。 */
  env?: Record<string, string>;
  cwd?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (cause: unknown) => void;
}

/** 通过子进程 stdin/stdout 传输换行分隔 JSON-RPC 2.0 消息。 */
export class StdioTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly exitPromise: Promise<void>;
  private resolveExit: (() => void) | undefined;

  private nextId = 1;
  private buffer = '';
  private stderr = '';
  private closed = false;
  private exited = false;

  constructor(options: StdioTransportOptions) {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    this.child = spawn(options.command, options.args, {
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.handleData(chunk);
    });
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-2048);
    });
    this.child.on('error', (cause) => {
      this.handleExit(
        new HarnessError(`MCP stdio 进程启动失败：${errorMessage(cause)}`, {
          code: 'MCP_TRANSPORT_ERROR',
          cause,
        }),
      );
    });
    this.child.on('close', (code, signal) => {
      this.handleExit(
        new HarnessError(
          `MCP stdio 进程已退出（code=${code ?? 'null'}${signal !== null ? `, signal=${signal}` : ''}）${this.stderrExcerpt()}`,
          { code: 'MCP_TRANSPORT_CLOSED' },
        ),
      );
    });
    this.child.stdin.on('error', (cause) => {
      this.handleExit(
        new HarnessError(`MCP stdio 写入失败：${errorMessage(cause)}`, {
          code: 'MCP_TRANSPORT_ERROR',
          cause,
        }),
      );
    });
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed || this.exited) {
      return Promise.reject(
        new HarnessError('MCP stdio 连接已关闭', { code: 'MCP_TRANSPORT_CLOSED' }),
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      payload.params = params;
    }

    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = (action: () => void): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        this.pending.delete(id);
        action();
      };
      this.pending.set(id, {
        resolve: (value) => {
          settle(() => resolve(value));
        },
        reject: (cause) => {
          settle(() => reject(cause));
        },
      });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending
            .get(id)
            ?.reject(
              new HarnessError(`MCP 请求 "${method}" 超时（${timeoutMs} ms）`, {
                code: 'MCP_TIMEOUT',
              }),
            );
        }, timeoutMs);
      }
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (cause) {
        this.pending.get(id)?.reject(
          new HarnessError(`MCP stdio 写入失败：${errorMessage(cause)}`, {
            code: 'MCP_TRANSPORT_ERROR',
            cause,
          }),
        );
      }
    });
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    if (this.closed || this.exited) {
      throw new HarnessError('MCP stdio 连接已关闭', { code: 'MCP_TRANSPORT_CLOSED' });
    }
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      payload.params = params;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (cause) {
      throw new HarnessError(`MCP stdio 写入失败：${errorMessage(cause)}`, {
        code: 'MCP_TRANSPORT_ERROR',
        cause,
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new HarnessError('MCP stdio 连接已关闭', { code: 'MCP_TRANSPORT_CLOSED' }));
    if (this.exited) {
      return;
    }
    try {
      this.child.stdin.end();
    } catch {
      // 忽略关闭标准输入时的错误。
    }
    this.child.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      if (!this.exited) {
        this.child.kill('SIGKILL');
      }
    }, 1000);
    await this.exitPromise;
    clearTimeout(forceTimer);
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.trim() !== '') {
        this.handleLine(line);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (cause) {
      this.failAll(
        new HarnessError('MCP stdio 返回了非法 JSON', {
          code: 'MCP_PROTOCOL_ERROR',
          cause,
        }),
      );
      return;
    }
    if (!isRecord(message)) {
      this.failAll(
        new HarnessError('MCP stdio 响应必须是 JSON 对象', { code: 'MCP_PROTOCOL_ERROR' }),
      );
      return;
    }
    const id = message.id;
    if (typeof id !== 'number') {
      // 服务端通知或非请求响应，首版忽略。
      return;
    }
    const pending = this.pending.get(id);
    if (pending === undefined) {
      return;
    }
    try {
      pending.resolve(extractJsonRpcResult(message, id));
    } catch (cause) {
      pending.reject(cause);
    }
  }

  private handleExit(reason: HarnessError): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.closed = true;
    this.failAll(reason);
    this.resolveExit?.();
  }

  private failAll(cause: HarnessError): void {
    for (const pending of [...this.pending.values()]) {
      pending.reject(cause);
    }
    this.pending.clear();
  }

  private stderrExcerpt(): string {
    const trimmed = this.stderr.trim();
    return trimmed === '' ? '' : `：${trimmed.slice(-500)}`;
  }
}
