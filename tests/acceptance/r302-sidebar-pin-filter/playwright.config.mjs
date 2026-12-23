import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r302-sidebar-pin-filter.spec.mjs',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R302_OUTPUT_DIR || '/private/var/tmp/pw-results-r302-sidebar-pin-filter',
  use: {
    baseURL: process.env.R302_BASE_URL || 'http://127.0.0.1:6861',
    browserName: 'webkit',
    viewport: { width: 1280, height: 820 },
    actionTimeout: 10_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
