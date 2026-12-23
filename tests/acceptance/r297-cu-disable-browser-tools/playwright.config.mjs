import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r297-cu-disable-browser-tools.spec.mjs',
  timeout: 45_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R297_OUTPUT_DIR || '/private/var/tmp/pw-results-r297-cu-disable-browser-tools',
  use: {
    baseURL: process.env.R297_BASE_URL || 'http://127.0.0.1:6897',
    browserName: 'webkit',
    viewport: { width: 1280, height: 820 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
