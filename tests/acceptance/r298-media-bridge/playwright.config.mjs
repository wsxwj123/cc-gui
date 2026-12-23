import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r298-media-bridge.spec.mjs',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R298_OUTPUT_DIR || '/private/var/tmp/pw-results-r298-media-bridge',
  use: {
    baseURL: process.env.R298_BASE_URL || 'http://127.0.0.1:6898',
    browserName: 'webkit',
    viewport: { width: 1280, height: 820 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
