import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: '/private/var/tmp/pw-results-r287-skin-prompt-simplify/test-output',
  use: {
    baseURL: process.env.R287_BASE_URL || 'http://127.0.0.1:6772',
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'off',
  },
});
