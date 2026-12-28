import { hashPassword } from '../auth/password.ts';

/** 禁止从命令行参数读取密码（会进入 shell history 与 ps 输出）。 */
async function readPassword(): Promise<string> {
  if (process.argv.length > 2) {
    throw new Error('禁止通过命令行参数传入密码，请使用交互终端或 stdin 管道');
  }
  if (process.stdin.isTTY) {
    return readMaskedLine();
  }
  return readStdinLine();
}

function readStdinLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline >= 0) {
        process.stdin.pause();
        resolve(data.slice(0, newline).replace(/\r$/, ''));
      }
    });
    process.stdin.on('end', () => {
      const newline = data.indexOf('\n');
      resolve((newline >= 0 ? data.slice(0, newline) : data).replace(/\r$/, ''));
    });
    process.stdin.on('error', reject);
  });
}

function readMaskedLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    let input = '';
    const stdin = process.stdin;
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(input);
          return;
        }
        if (char === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('已取消'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          input = input.slice(0, -1);
          continue;
        }
        input += char;
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    if (typeof stdin.setRawMode !== 'function') {
      reject(new Error('当前终端不支持隐藏输入'));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    process.stdout.write('输入待哈希密码: ');
  });
}

async function main(): Promise<void> {
  const password = await readPassword();
  if (password === '') {
    throw new Error('密码不能为空');
  }
  process.stdout.write(`${hashPassword(password)}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`hash-password 失败：${message}\n`);
  process.exit(1);
});
