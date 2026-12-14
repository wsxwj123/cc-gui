// r230 MCP 开关(工作区停用 / 启用)验收。只由 run.sh 调起(它起后端 / 假上游 / dev server 并注入 R230_*)。串行,用例互不依赖。
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: /\.artifacts/,
  fullyParallel: false,
  workers: 1,
  timeout: 170_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: process.env.R230_ROOT ? `${process.env.R230_ROOT}/last-run.json` : '.artifacts/last-run.json' }]],
  outputDir: '.artifacts/playwright',
  use: {
    browserName: 'webkit', headless: true,
    baseURL: process.env.R230_UI_BASE || undefined,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 15_000, navigationTimeout: 40_000,
    screenshot: 'off', video: 'off', trace: 'off',
  },
});
