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
const browserRaw = String(process.env.BROWSER_PROJECT || process.env.R370_BROWSER || 'chromium').toLowerCase();

const allProjects = [
  {
    name: 'chromium',
    use: {
      browserName: 'chromium',
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      headless: true,
    },
  },
  {
    name: 'webkit',
    use: {
      browserName: 'webkit',
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      headless: true,
    },
  },
];

const projects = browserRaw === 'both' || browserRaw === 'all'
  ? allProjects
  : allProjects.filter((p) => p.name === (browserRaw === 'webkit' ? 'webkit' : 'chromium'));

const outputDir = process.env.R370_PW_OUTPUT_DIR
  || path.join(MAIN_REPO, '.devflow', 'pw-results-r370', 'test-output');

export default defineConfig({
  testDir: __dirname,
  testMatch: /0[12]-.*\.spec\.mjs$/,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  retries: 0,
  reporter: [['list']],
  outputDir,
  use: {
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 25_000,
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects,
});
