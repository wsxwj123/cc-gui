import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r303-artifacts-drawer.spec.mjs',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R303_OUTPUT_DIR || '/private/var/tmp/pw-results-r303-artifacts-drawer',
  use: {
    baseURL: process.env.R303_BASE_URL || 'http://127.0.0.1:6861',
    browserName: 'webkit',
    viewport: { width: 1360, height: 860 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
