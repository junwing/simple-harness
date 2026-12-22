import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('../..', import.meta.url));
const examplePath = fileURLToPath(new URL('../../examples/custom-tool.ts', import.meta.url));

function runExample(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [examplePath], { cwd: workspace });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('examples/custom-tool.ts 可直接用 node 运行并完成一次工具调用循环', async () => {
  const { code, stdout, stderr } = await runExample();

  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /我来查询一下北京的天气。/);
  assert.match(stdout, /\[调用工具\] get_weather\(\{"city":"北京"\}\)/);
  assert.match(stdout, /\[工具结果\] 北京：晴，25℃/);
  assert.match(stdout, /北京当前晴，气温 25℃。/);
  assert.match(stdout, /\[结束\] reason=completed/);
  assert.match(stdout, /tool_use:get_weather/);
  assert.match(stdout, /tool_result:"北京：晴，25℃"/);
});
