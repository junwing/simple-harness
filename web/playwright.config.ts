import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['line']],
  outputDir: '../test-results',
  use: {
    baseURL: 'http://127.0.0.1:8792',
    headless: true,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node e2e/serve.mjs',
    url: 'http://127.0.0.1:8792/api/health',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
