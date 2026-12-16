import { defineConfig } from '@playwright/test';

// 只做接口级验收(HTTP + WebSocket),不开浏览器页面。
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
  testIgnore: ['**/.artifacts/**', '**/node_modules/**'],
  globalSetup: './global-setup.mjs',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: '.artifacts/playwright',
  projects: [{ name: 'api' }],
});
