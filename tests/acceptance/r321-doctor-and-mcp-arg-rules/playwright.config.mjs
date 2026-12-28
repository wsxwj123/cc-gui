import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const worktreeRoot = path.resolve(suiteDir, '..', '..', '..');
// 工作树位于 <主仓>/.claude/worktrees/<name> 时解析到主仓根，合并后直接指向当前仓库根
const mainRepoRoot = path.basename(path.dirname(worktreeRoot)) === 'worktrees'
  ? path.resolve(worktreeRoot, '..', '..', '..')
  : worktreeRoot;
const resultsRoot = path.join(mainRepoRoot, '.devflow', 'pw-results-r321');

export default defineConfig({
  testDir: '.',
  testMatch: /ui\.spec\.mjs$/,
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list'], ['json', { outputFile: path.join(resultsRoot, 'results.json') }]],
  outputDir: path.join(resultsRoot, 'test-output'),
  use: {
    headless: true,
    actionTimeout: 12_000,
    navigationTimeout: 45_000,
    viewport: { width: 1440, height: 960 },
    screenshot: 'only-on-failure',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
