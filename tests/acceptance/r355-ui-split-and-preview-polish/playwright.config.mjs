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
  } catch { /* 回退路径解析 */ }
  const normalized = worktree.replace(/\\/g, '/');
  if (normalized.includes('/.claude/worktrees/')) {
    return path.resolve(worktree, '../../..');
  }
  return worktree;
}

const MAIN_REPO = resolveMainRepo(WORKTREE);
const DEFAULT_OUT = path.join(MAIN_REPO, '.devflow', 'pw-results-r355', 'test-output');

const rawBrowser = (process.env.R355_BROWSER || 'all').toLowerCase();
const projects = rawBrowser === 'chromium'
  ? [{ name: 'chromium', use: { browserName: 'chromium' } }]
  : rawBrowser === 'webkit'
    ? [{ name: 'webkit', use: { browserName: 'webkit' } }]
    : [
        { name: 'chromium', use: { browserName: 'chromium' } },
        { name: 'webkit', use: { browserName: 'webkit' } },
      ];

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**', '**/helpers/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R355_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    baseURL: process.env.R355_BASE_URL || 'http://127.0.0.1:6841',
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 25_000,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects,
});
