import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const requestedProject = String(
  process.env.PLAYWRIGHT_PROJECT || process.env.BROWSER_PROJECT || 'chromium',
).toLowerCase();

const projects = requestedProject === 'both'
  ? [
      { name: 'chromium', use: { browserName: 'chromium' } },
      { name: 'webkit', use: { browserName: 'webkit' } },
    ]
  : [
      requestedProject === 'webkit'
        ? { name: 'webkit', use: { browserName: 'webkit' } }
        : { name: 'chromium', use: { browserName: 'chromium' } },
    ];

export default defineConfig({
  testDir: '.',
  testMatch: /fonts\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R374_OUTPUT_DIR || path.join(os.tmpdir(), 'pw-results-r374-official-fonts'),
  use: {
    baseURL: process.env.R374_BASE_URL || 'http://127.0.0.1:6750',
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    viewport: { width: 1280, height: 900 },
    screenshot: 'only-on-failure',
    video: 'off',
    trace: 'off',
  },
  projects,
});
