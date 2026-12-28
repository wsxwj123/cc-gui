import { defineConfig } from '@playwright/test';

const browserName = (process.env.R325_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';
const outputDir = process.env.R325_OUTPUT_DIR || '/private/var/tmp/cgui-r325-pw-output';

export default defineConfig({
  testDir: '.',
  testMatch: /r325-.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list']],
  outputDir,
  use: {
    baseURL: process.env.R325_BASE_URL || 'http://127.0.0.1:6711',
    browserName,
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    viewport: { width: 1440, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [
    {
      name: browserName,
      use: { browserName },
    },
  ],
});
