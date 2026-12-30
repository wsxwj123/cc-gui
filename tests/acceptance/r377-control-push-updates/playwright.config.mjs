import path from 'node:path';
import os from 'node:os';
import { defineConfig } from '@playwright/test';

const requestedProject = String(
  process.env.PLAYWRIGHT_PROJECT || process.env.BROWSER_PROJECT || process.env.R377_BROWSER || 'chromium',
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
  testMatch: /02-ui-control-feed\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/helpers/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R377_OUTPUT_DIR || path.join(os.tmpdir(), 'pw-results-r377-control-push-updates'),
  use: {
    baseURL: process.env.R377_BASE_URL || 'http://127.0.0.1:6800',
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 25_000,
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects,
});
