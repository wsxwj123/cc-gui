import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: '/private/var/tmp/pw-results-r294-split-horizontal-scroll/test-output',
  use: {
    baseURL: process.env.R294_BASE_URL || 'http://127.0.0.1:6792',
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
    trace: 'off',
  },
});
