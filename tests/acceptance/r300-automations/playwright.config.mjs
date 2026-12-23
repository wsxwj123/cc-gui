import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r300-automations.spec.mjs',
  timeout: 90_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R300_OUTPUT_DIR || '/private/var/tmp/pw-results-r300-automations',
  use: {
    baseURL: process.env.R300_BASE_URL || 'http://127.0.0.1:6899',
    browserName: 'webkit',
    viewport: { width: 1360, height: 860 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
