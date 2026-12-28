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
  } catch {
    // fallback
  }
  const normalized = worktree.replace(/\\/g, '/');
  if (normalized.includes('/.claude/worktrees/')) {
    return path.resolve(worktree, '../../..');
  }
  return worktree;
}

const MAIN_REPO = resolveMainRepo(WORKTREE);
const DEFAULT_OUT = path.join(MAIN_REPO, '.devflow', 'pw-results-r328d', 'test-output');
const browserName = (process.env.R328D_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R328D_OUTPUT_DIR || DEFAULT_OUT,
  use: {
    baseURL: process.env.R328D_BASE_URL,
    browserName,
    headless: true,
    actionTimeout: 8_000,
    navigationTimeout: 25_000,
    viewport: { width: 1280, height: 860 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: browserName, use: { browserName } }],
});
