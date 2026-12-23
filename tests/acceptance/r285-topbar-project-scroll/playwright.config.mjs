import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs/,
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  outputDir: '/tmp/pw-results-r285-topbar-project-scroll/test-output',
  use: {
    browserName: 'webkit',
    baseURL: process.env.R285_BASE_URL || 'http://127.0.0.1:6761',
    viewport: { width: 1280, height: 720 },
    trace: 'off',
    screenshot: 'only-on-failure',
  },
});
