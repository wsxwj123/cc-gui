import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const mode = (process.env.R387_BROWSER || 'chromium').toLowerCase();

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

const projects = mode === 'all'
  ? allProjects
  : allProjects.filter((p) => p.name === mode);

export default defineConfig({
  testDir: dir,
  testMatch: /.*\.spec\.mjs$/,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  projects: projects.length ? projects : [allProjects[0]],
});
