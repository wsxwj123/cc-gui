import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const DEFAULT_OUT = path.join(os.tmpdir(), 'cgui-r389-pw-output');
const rawProject = (process.env.PLAYWRIGHT_PROJECT || process.env.R389_BROWSER || 'chromium').toLowerCase();
const browserName = rawProject === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**', '**/helpers/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R389_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    baseURL: process.env.R389_BASE_URL || 'http://127.0.0.1:6970',
    browserName,
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 25_000,
    viewport: { width: 1440, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: browserName, use: { browserName } }],
});
