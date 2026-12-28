import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '../../..');

function resolveMainRepo(worktree) {
  try {
    const commonDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) return path.resolve(worktree, commonDir, '..');
  } catch { /* fallback */ }
  const normalized = worktree.replace(/\\/g, '/');
  if (normalized.includes('/.claude/worktrees/')) {
    return path.resolve(worktree, '../../..');
  }
  return worktree;
}

const MAIN_REPO = resolveMainRepo(WORKTREE);
const browserName = (process.env.R325B_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';
const outputDir = process.env.R325B_OUTPUT_DIR || path.join(MAIN_REPO, '.devflow', 'pw-results-r325b', 'test-output');

export default defineConfig({
  testDir: '.',
  testMatch: /r325b-.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list']],
  outputDir,
  use: {
    baseURL: process.env.R325B_BASE_URL || 'http://127.0.0.1:6711',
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
