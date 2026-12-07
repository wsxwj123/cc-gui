// r228 原生文件快照验收。只由 run.sh 调起(它起隔离后端 + 假模型接口 + dev server 并注入环境变量)。浏览器 webkit(真机是 WKWebView)。
import { defineConfig } from '@playwright/test';

const phase = process.env.R228_PHASE || 'main';
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: /\.artifacts/,
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: `.artifacts/last-run-${phase}.json` }], ['junit', { outputFile: `.artifacts/junit-${phase}.xml` }]],
  outputDir: `.artifacts/playwright-${phase}`,
  use: {
    browserName: 'webkit',
    headless: true,
    baseURL: process.env.R228_UI_BASE || undefined,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 15_000,
    navigationTimeout: 40_000,
    screenshot: 'only-on-failure',
    video: 'off',
    trace: 'off',
  },
});
