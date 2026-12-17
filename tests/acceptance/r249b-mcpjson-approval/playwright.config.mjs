// r249b .mcp.json 服务器逐个批准验收。只由 run.sh 调起(它起假上游与 dev server、注入 R249B_*)。串行,用例互不依赖,每条用例自带全新家目录与后端。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/.artifacts/**', '**/node_modules/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: path.join(suiteDir, '.artifacts', 'results.json') }]],
  outputDir: '.artifacts/playwright',
  use: {
    browserName: 'webkit', headless: true,
    baseURL: 'http://127.0.0.1:7872',
    viewport: { width: 1500, height: 1000 },
    actionTimeout: 12_000, navigationTimeout: 60_000,
    screenshot: 'off', video: 'off', trace: 'off',
  },
});
