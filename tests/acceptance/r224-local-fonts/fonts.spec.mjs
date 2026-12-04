import { test, expect } from '@playwright/test';

// r224:首页字体改由本机服务提供。只经浏览器打开首页 + 观察网络请求,不碰内部模块。
const BASE = process.env.BASE_URL || 'http://127.0.0.1:6991';
const LOCAL_HOST = new URL(BASE).host; // 127.0.0.1:6991
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const DOCK = '[data-cgui="panel-dock"]';

const isHttpLike = (u) => /^(https?|wss?):/i.test(u);
const hostOf = (u) => { try { return new URL(u).host; } catch { return `(无法解析:${u})`; } };

test.describe('r224 本机字体', () => {
  test('1 外部字体主机一直不回应时,10 秒内主界面可见', async ({ page, context }) => {
    // 请求发出后既不返回也不报错:路由处理函数永不 continue / fulfill / abort
    await context.route((url) => FONT_HOSTS.includes(url.hostname), () => new Promise(() => {}));
    const t0 = Date.now();
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.locator(DOCK).first(), '字体主机挂起时主界面应在 10 秒内可见').toBeVisible({ timeout: 10_000 });
    expect(Date.now() - t0, '从发起打开到主界面可见的耗时(毫秒)').toBeLessThan(10_000);
  });

  test('2 首页发出的每个请求都指向本机服务,且首页 HTML 不含谷歌字体地址', async ({ page }) => {
    const hosts = [];
    page.on('request', (r) => { if (isHttpLike(r.url())) hosts.push({ url: r.url(), host: hostOf(r.url()) }); });
    page.on('websocket', (ws) => { hosts.push({ url: ws.url(), host: hostOf(ws.url()) }); });
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.locator(DOCK).first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(3000);

    expect(hosts.length, '至少应观察到首页自身请求').toBeGreaterThan(0);
    const foreign = hosts.filter((h) => h.host !== LOCAL_HOST).map((h) => h.url);
    expect(foreign, '发往非本机主机的请求').toEqual([]);

    const res = await fetch(`${BASE}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.length).toBeGreaterThan(0);
    for (const h of FONT_HOSTS) expect(html.includes(h), `首页 HTML 原文不应出现 ${h}`).toBe(false);
  });

  test('3 外部网络全断时五种字体描述都能加载,字体文件来自本机、200、font/woff2', async ({ page, context }) => {
    // 所有发往本机以外主机的请求立即失败
    await context.route((url) => url.host !== LOCAL_HOST, (route) => route.abort('connectionrefused'));
    const fontReqs = [];
    const fontResps = [];
    page.on('request', (r) => { if (r.resourceType() === 'font') fontReqs.push(r.url()); });
    page.on('response', (resp) => {
      if (resp.request().resourceType() === 'font') {
        fontResps.push({ url: resp.url(), status: resp.status(), type: resp.headers()['content-type'] || '' });
      }
    });
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.locator(DOCK).first()).toBeVisible({ timeout: 30_000 });

    const descs = [
      '300 16px "Newsreader"',
      'italic 400 16px "Newsreader"',
      '600 16px "DM Sans"',
      'italic 400 16px "DM Sans"',
      '500 16px "JetBrains Mono"',
    ];
    for (const d of descs) {
      const r = await page.evaluate(async (desc) => {
        const faces = await document.fonts.load(desc);
        return { n: faces.length, statuses: faces.map((f) => f.status) };
      }, d);
      expect(r.n, `${d} 加载到的字体数`).toBeGreaterThanOrEqual(1);
      expect(r.statuses.every((s) => s === 'loaded'), `${d} 状态应全部为 loaded,实际 ${JSON.stringify(r.statuses)}`).toBe(true);
    }

    expect(fontReqs.length, '页面应请求了字体文件').toBeGreaterThanOrEqual(1);
    const foreign = fontReqs.filter((u) => hostOf(u) !== LOCAL_HOST);
    expect(foreign, '发往非本机主机的字体请求').toEqual([]);
    expect(fontResps.length, '每个字体请求都应有响应').toBe(fontReqs.length);
    for (const f of fontResps) {
      expect(f.status, `${f.url} 响应码`).toBe(200);
      expect(f.type.split(';')[0].trim().toLowerCase(), `${f.url} 内容类型`).toBe('font/woff2');
    }
  });

  test('4 相邻回归:外部网络不受限时 5 秒内主界面可见且无未捕获脚本错误', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message ? e.message : e)));
    const t0 = Date.now();
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.locator(DOCK).first(), '主界面应在 5 秒内可见').toBeVisible({ timeout: 5_000 });
    expect(Date.now() - t0, '从发起打开到主界面可见的耗时(毫秒)').toBeLessThan(5_000);
    await page.waitForTimeout(1000);
    expect(errors, '未捕获的脚本错误').toEqual([]);
  });
});
