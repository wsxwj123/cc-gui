// 跑用例之前的一次性预检:确认页面端口是本套件的 7832、后端 7831 里有本套件的夹具会话;再用一次性浏览器把首页打开一遍热身。
import fs from 'node:fs';
import { webkit } from '@playwright/test';
import { BACKEND, PAGE_PORT, manifestPath, EnvironmentBlocked } from './helpers/fixtures.mjs';

export default async function globalSetup() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL (use run.sh)');
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port) !== PAGE_PORT) throw new EnvironmentBlocked(`BASE_URL ${baseURL} 不是本套件的 127.0.0.1:${PAGE_PORT}`);
  if (!fs.existsSync(manifestPath())) throw new EnvironmentBlocked(`缺 ${manifestPath()}(run.sh 会生成)`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath(), 'utf8'));
  const health = await fetch(`${BACKEND}/api/health`).catch((e) => { throw new EnvironmentBlocked(`health 不通:${e.message}`); });
  if (!health.ok) throw new EnvironmentBlocked(`health HTTP ${health.status}`);
  const search = await fetch(`${BACKEND}/api/search?q=${encodeURIComponent(manifest.seed.marker)}`).then((r) => r.json());
  if (!(Array.isArray(search?.hits) && search.hits.length)) throw new EnvironmentBlocked(`后端 ${BACKEND} 里搜不到夹具会话 ${manifest.seed.marker}:数据根不是本套件的`);
  const browser = await webkit.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.addInitScript(() => { try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ } });
    await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-cgui="panel-dock"]').waitFor({ state: 'visible', timeout: 150_000 }).catch((e) => {
      throw new EnvironmentBlocked(`热身:首页 150s 内没画出来(${e.message.split('\n')[0]})`);
    });
  } finally {
    await browser.close();
  }
  process.stdout.write(`[R247] 预检通过:页面 ${baseURL} 后端 ${BACKEND} version=${(await health.json()).version}\n`);
}
