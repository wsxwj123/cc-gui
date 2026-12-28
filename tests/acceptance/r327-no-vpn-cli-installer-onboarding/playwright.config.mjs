import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const TMP_BASE = fs.existsSync('/private/var/tmp')
  ? '/private/var/tmp'
  : fs.realpathSync(os.tmpdir());
const DEFAULT_OUT = path.join(TMP_BASE, 'cgui-r327-pw-results');
const browserName = (process.env.R327_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /04-ui-onboarding\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R327_PW_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    browserName,
    headless: true,
    actionTimeout: 8_000,
    navigationTimeout: 20_000,
    viewport: { width: 1360, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: browserName, use: { browserName } }],
});
