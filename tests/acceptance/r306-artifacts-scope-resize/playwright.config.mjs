import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r306-artifacts-scope-resize.spec.mjs',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R306_OUTPUT_DIR || '/private/var/tmp/pw-results-r306-artifacts-scope-resize',
  use: {
    baseURL: process.env.R306_BASE_URL || 'http://127.0.0.1:6881',
    browserName: 'webkit',
    viewport: { width: 1360, height: 860 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
