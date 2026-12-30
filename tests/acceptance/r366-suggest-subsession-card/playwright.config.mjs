import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const DEFAULT_OUT = path.join(os.tmpdir(), 'cgui-r366-pw-output');
const rawProject = (process.env.PLAYWRIGHT_PROJECT || process.env.BROWSER_PROJECT || process.env.R366_BROWSER || 'chromium').toLowerCase();

const ALL_PROJECTS = [
  { name: 'chromium', use: { browserName: 'chromium' } },
  { name: 'webkit', use: { browserName: 'webkit' } },
];

const projects = rawProject === 'both'
  ? ALL_PROJECTS
  : (rawProject === 'webkit' ? [ALL_PROJECTS[1]] : [ALL_PROJECTS[0]]);

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**', '**/helpers/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 75_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R366_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    baseURL: process.env.R366_BASE_URL || 'http://127.0.0.1:6770',
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 25_000,
    viewport: { width: 1440, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects,
});
