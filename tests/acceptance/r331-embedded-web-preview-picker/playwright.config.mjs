import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '..', '..', '..');

function resolveMainRepo() {
  try {
    let commonDir = execFileSync('git', ['-C', WORKTREE, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) {
      if (!path.isAbsolute(commonDir)) commonDir = path.resolve(WORKTREE, commonDir);
      if (fs.existsSync(commonDir)) return path.resolve(commonDir, '..');
    }
  } catch { /* ignore */ }
  const marker = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
  const idx = WORKTREE.indexOf(marker);
  return idx !== -1 ? WORKTREE.slice(0, idx) : WORKTREE;
}

const MAIN_REPO = resolveMainRepo();
const DEFAULT_OUTPUT_DIR = path.join(MAIN_REPO, '.devflow', 'pw-results-r331', 'test-output');
const browserName = (process.env.R331_BROWSER || 'chromium').toLowerCase() === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: '.',
  testMatch: /04-ui-web-preview-and-picker\.spec\.mjs$/,
  testIgnore: ['**/node_modules/**', '**/.artifacts/**'],
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.R331_PW_OUTPUT_DIR || DEFAULT_OUTPUT_DIR,
  use: {
    browserName,
    headless: true,
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
    viewport: { width: 1360, height: 880 },
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
  projects: [{ name: browserName, use: { browserName } }],
});
