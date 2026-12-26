import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const pidFile = process.argv[2];
if (pidFile !== undefined) {
  writeFileSync(pidFile, String(process.pid), 'utf8');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') {
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) {
    return;
  }
  let result = {};
  if (message.method === 'initialize') {
    result = {
      protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp', version: '1.0.0' },
    };
  } else if (message.method === 'tools/list') {
    result = { tools: [] };
  } else if (message.method === 'ping') {
    result = {};
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
