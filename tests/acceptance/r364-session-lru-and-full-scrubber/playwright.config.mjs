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
  } catch { /* ignore */ }
  const normalized = worktree.replace(/\\/g, '/');
  if (normalized.includes('/.claude/worktrees/')) {
    return path.resolve(worktree, '../../..');
  }
  return worktree;
}

const MAIN_REPO = resolveMainRepo(WORKTREE);
const DEFAULT_OUT = path.join(MAIN_REPO, '.devflow', 'pw-results-r364', 'test-output');

const rawBrowser = String(process.env.BROWSER_PROJECT || process.env.R364_BROWSER || 'chromium').trim().toLowerCase();
const projects = rawBrowser === 'both'
  ? [
      { name: 'chromium', use: { browserName: 'chromium' } },
      { name: 'webkit', use: { browserName: 'webkit' } },
    ]
  : [
      {
        name: rawBrowser === 'webkit' ? 'webkit' : 'chromium',
        use: { browserName: rawBrowser === 'webkit' ? 'webkit' : 'chromium' },
      },
    ];

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 12_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R364_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    headless: true,
    acceptDownloads: true,
    actionTimeout: 12_000,
    navigationTimeout: 25_000,
    viewport: { width: 1380, height: 880 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects,
});
