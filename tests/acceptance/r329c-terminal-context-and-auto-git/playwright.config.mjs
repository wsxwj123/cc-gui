import { defineConfig } from '@playwright/test';

const browserName = (process.env.R329C_BROWSER || 'chromium').toLowerCase();
const baseURL = process.env.R329C_BASE_URL || 'http://127.0.0.1:6741';
const outputDir = process.env.R329C_OUTPUT_DIR || '/private/var/tmp/cgui-r329c-pw-out';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir,
  use: {
    baseURL,
    browserName: browserName === 'webkit' ? 'webkit' : 'chromium',
    headless: true,
    viewport: { width: 1360, height: 860 },
    actionTimeout: 10_000,
    trace: 'off',
    screenshot: 'off',
  },
});
