// 跑用例之前的一次性预检:确认 BASE_URL 指本套件自己的隔离实例、健康接口可用,并用一次性浏览器把首页打开热身。
import fs from 'node:fs';
import { webkit } from '@playwright/test';
import { getRuntime } from './helpers/runtime.mjs';
import { manifestPath } from './helpers/fixtures.mjs';

export default async function globalSetup() {
  if (!fs.existsSync(manifestPath())) throw new Error(`[R250] 缺少 ${manifestPath()},请用 run.sh 启动`);
  const { baseURL, backend } = getRuntime();
  const health = await fetch(`${backend}/api/health`).catch((e) => { throw new Error(`[R250] 后端健康接口不可达 ${backend}: ${e.message}`); });
  if (!health.ok) throw new Error(`[R250] 后端健康接口 HTTP ${health.status}`);
  const browser = await webkit.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-cgui="panel-dock"]').waitFor({ state: 'visible', timeout: 150_000 }).catch((e) => {
      throw new Error(`[R250] 热身:首页 150s 内没画出来(${e.message.split('\n')[0]})`);
    });
  } finally {
    await browser.close();
  }
  process.stdout.write(`[R250] 预检通过:页面 ${baseURL} 后端 ${backend}\n`);
}
