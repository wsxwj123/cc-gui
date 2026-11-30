// 跑用例之前的预检:BASE_URL 指的是本套件自己的页面端口、后端健康、后端读的确实是隔离家目录(探针会话);
// 再用一次性浏览器把首页打开一遍(Vite 预构建热身)。任何一步不过都按 ENVIRONMENT_BLOCKED 退出,不发任何删除请求。
import { webkit } from '@playwright/test';
import { getRuntime, EnvironmentBlocked, assertBackendIsolated } from './helpers/env.mjs';

export default async function globalSetup() {
  const { baseURL, port, backend } = getRuntime();
  const health = await fetch(`${backend}/api/health`).catch((e) => { throw new EnvironmentBlocked(`health unreachable at ${backend}: ${e.message}`); });
  if (!health.ok) throw new EnvironmentBlocked(`health returned HTTP ${health.status}`);
  const info = await health.json();
  await assertBackendIsolated();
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
  process.stdout.write(`[R220] 预检通过:页面 ${baseURL}(port=${port}),后端 ${backend} version=${info.version},隔离家目录已核实\n`);
}
