import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'r304-ui.spec.mjs',
  timeout: 45_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: process.env.R304_OUTPUT_DIR || '/private/var/tmp/pw-results-r304-model-fetch-proxy-upstream',
  use: {
    baseURL: process.env.R304_BASE_URL || 'http://127.0.0.1:6851',
    browserName: 'webkit',
    viewport: { width: 1280, height: 820 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
