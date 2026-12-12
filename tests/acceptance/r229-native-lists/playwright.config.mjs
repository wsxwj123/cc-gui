// r229 四个列表改读命令行 —— 验收。只由 run.sh 调起(它起后端 / 假上游 / 夹具 / dev server 并注入 R229_*)。串行,用例互不依赖顺序(文件顺序只用来让「不能有会话进程」的用例先跑)。
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: /\.artifacts/,
  fullyParallel: false,
  workers: 1,
  timeout: 150_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: process.env.R229_ROOT ? `${process.env.R229_ROOT}/last-run.json` : '.artifacts/last-run.json' }]],
  outputDir: '.artifacts/playwright',
  use: {
    browserName: 'webkit', headless: true,
    baseURL: process.env.R229_UI_BASE || undefined,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 15_000, navigationTimeout: 40_000,
    screenshot: 'off', video: 'off', trace: 'off',
  },
});
