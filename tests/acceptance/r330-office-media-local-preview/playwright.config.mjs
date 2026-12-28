import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const tmpBase = process.platform === 'darwin' ? '/private/var/tmp' : os.tmpdir();
const DEFAULT_OUT = path.join(tmpBase, `cgui-r330-pw-output-${process.pid}`);
const browserName = (process.env.R330_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /r330-office-media\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R330_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    baseURL: process.env.R330_BASE_URL || 'http://127.0.0.1:6711',
    browserName,
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    viewport: { width: 1280, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [
    {
      name: browserName,
      use: { browserName },
    },
  ],
});
