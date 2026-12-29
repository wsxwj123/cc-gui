// r343-chat-inline-media-preview 公共黑盒 UI 驱动与隔离守卫（仅经公开 DOM/ARIA/data-testid/HTTP 交互）
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';

export const BASE_URL = process.env.R343_BASE_URL || 'http://127.0.0.1:6741';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

export function assertIsolatedRuntime() {
  const u = new URL(BASE_URL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
    throw new Error(`拒绝非本机回环地址 BASE_URL=${BASE_URL}`);
  }
  const port = Number(u.port || 80);
  if (PROTECTED_PORTS.has(port) || port < 6741 || port > 6769) {
    throw new Error(`拒绝受保护或越界端口 port=${port}（仅允许 6741–6769）`);
  }
}

let _manifest = null;
export function getManifest() {
  if (_manifest) return _manifest;
  const p = process.env.R343_MANIFEST;
  if (!p || !fs.existsSync(p)) {
    throw new Error(`缺少 R343_MANIFEST=${p || ''}，请经 run.sh 启动验收测试`);
  }
  _manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  return _manifest;
}

export async function rawFetch(method, pathname, { headers = {}, body = undefined } = {}) {
  assertIsolatedRuntime();
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE_URL}${pathname}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  const outHeaders = {};
  res.headers.forEach((v, k) => { outHeaders[k.toLowerCase()] = v; });
  return { status: res.status, headers: outHeaders, body: buf, text, json };
}

export const test = base.extend({
  allowedExternalPrefixes: [[], { option: true }],
  page: async ({ page, allowedExternalPrefixes }, use) => {
    assertIsolatedRuntime();
    const pageErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];
    const unexpectedExternal = [];
    const protectedHits = [];
    const baseOrigin = new URL(BASE_URL).origin;

    page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (!/^https?:\/\//i.test(url)) return;
      try {
        const parsed = new URL(url);
        const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
        if (PROTECTED_PORTS.has(port) && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())) {
          protectedHits.push(`${req.method()} ${url}`);
          return;
        }
        if (parsed.origin !== baseOrigin) {
          const allowed = allowedExternalPrefixes.some((pfx) => url.startsWith(pfx));
          if (!allowed) {
            unexpectedExternal.push(`${req.method()} ${url}`);
          }
        }
      } catch { /* ignore */ }
    });

    await page.addInitScript(() => {
      window.__r343Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r343Unhandled.push(String(ev.reason || 'unhandledrejection'));
      });
      try {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch { /* ignore */ }
    });

    await use(page);

    try {
      const list = await page.evaluate(() => window.__r343Unhandled || []);
      unhandledRejections.push(...list);
    } catch { /* ignore */ }

    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '宿主页运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '宿主页不得出现未处理 Promise 拒绝').toEqual([]);
    expect(protectedHits, '严禁向受保护本地端口（含 6677）发起任何请求').toEqual([]);
    expect(unexpectedExternal, '验收期间严禁发起预期之外的外部网络请求').toEqual([]);
  },
});

export { expect };

export async function stubNoiseEndpoints(page) {
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
}

export async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '稍后配置', '知道了', '以后再说']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

let _bootSeq = 0;

export async function bootApp(page, { cleanStorage = false } = {}) {
  await stubNoiseEndpoints(page);
  _bootSeq += 1;
  const seedKey = `__r343_boot_${_bootSeq}_${Date.now()}`;
  await page.addInitScript(({ doClean, key }) => {
    try {
      if (!sessionStorage.getItem(key)) {
        if (doClean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        sessionStorage.setItem(key, '1');
      }
    } catch { /* ignore */ }
  }, { doClean: cleanStorage, key: seedKey });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-cgui="panel-dock"], [data-cgui="project-row"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

export async function expandWorkspace(page, wsName) {
  const escaped = wsName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRe = new RegExp(`(^|\\s)${escaped}(\\s|$)`);
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: exactRe }).first();
  await expect(projRow, `侧栏须展示工作区 ${wsName}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  return projRow;
}

export function chatTextarea(page) {
  return page.locator('[data-cgui="composer"] textarea, main textarea, textarea[placeholder*="输入"], textarea[placeholder*="发送"]').last();
}

export function rightPanel(page) {
  return page.locator('[data-testid="right-panel-shell"]').first();
}

export async function openSession(page, keyword, { wsName = 'ws-repo', cleanStorage = false } = {}) {
  await bootApp(page, { cleanStorage });
  if (wsName) await expandWorkspace(page, wsName);
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(targetRow, `侧栏须列出预置会话 ${keyword}`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
  await expect(chatTextarea(page), '加载会话后主聊天输入框须可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

export async function switchSession(page, keyword, wsName) {
  if (wsName) await expandWorkspace(page, wsName);
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(targetRow, `侧栏须可见目标会话 ${keyword}`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
  await expect(chatTextarea(page)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(200);
}

export async function waitImgDecoded(imgLocator, label, timeout = 12_000) {
  await expect(imgLocator, `${label} 须可见`).toBeVisible({ timeout });
  await expect.poll(
    () => imgLocator.evaluate((el) => el.complete && el.naturalWidth > 0),
    { timeout, message: `${label} 须成功解码且 naturalWidth > 0` },
  ).toBe(true);
}
