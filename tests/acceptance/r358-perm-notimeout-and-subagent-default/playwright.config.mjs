import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, '../../..');

function resolveMainRepo(worktree) {
  try {
    const commonDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) return path.resolve(worktree, commonDir, '..');
  } catch { /* 回退工作树路径推断 */ }
  const normalized = worktree.replace(/\\/g, '/');
  if (normalized.includes('/.claude/worktrees/')) {
    return path.resolve(worktree, '../../..');
  }
  return worktree;
}

const MAIN_REPO = resolveMainRepo(WORKTREE);
const DEFAULT_OUT = path.join(MAIN_REPO, '.devflow', 'pw-results-r358');
const browserName = (process.env.R358_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R358_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    browserName,
    headless: true,
    actionTimeout: 12_000,
    navigationTimeout: 30_000,
    viewport: { width: 1360, height: 900 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: browserName, use: { browserName } }],
});
