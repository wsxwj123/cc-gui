// r339-comment-ux-and-chat-links 公共黑盒工具（仅经公开 DOM/ARIA/data-testid/HTTP 交互，不导入源码）
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';

export const BASE_URL = process.env.R339_BASE_URL || 'http://127.0.0.1:6771';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isAllowedLoopbackPreviewUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return false;
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  return !PROTECTED_PORTS.has(port);
}

export function assertIsolatedRuntime() {
  const u = new URL(BASE_URL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
    throw new Error(`拒绝非本机环回地址 BASE_URL=${BASE_URL}`);
  }
  const port = Number(u.port || 80);
  if (PROTECTED_PORTS.has(port) || port < 6771 || port > 6799) {
    throw new Error(`拒绝受保护或越界端口 port=${port}（仅允许 6771-6799）`);
  }
}

let _manifest = null;
export function getManifest() {
  if (_manifest) return _manifest;
  const p = process.env.R339_MANIFEST;
  if (!p || !fs.existsSync(p)) {
    throw new Error(`缺少 R339_MANIFEST=${p || ''}，请经 run.sh 启动验收测试`);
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
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  const outHeaders = {};
  res.headers.forEach((v, k) => { outHeaders[k.toLowerCase()] = v; });
  return { status: res.status, headers: outHeaders, text, json };
}

export const test = base.extend({
  page: async ({ page }, use) => {
    assertIsolatedRuntime();
    const pageErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];
    const baseOrigin = new URL(BASE_URL).origin;
    const unexpectedExternal = [];

    page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url)) {
        try {
          const parsed = new URL(url);
          if (
            parsed.origin !== baseOrigin
            && !url.startsWith('https://slow.r339.invalid/')
            && !isAllowedLoopbackPreviewUrl(parsed)
          ) {
            unexpectedExternal.push(`${req.method()} ${url}`);
          }
        } catch { /* ignore */ }
      }
    });

    await page.addInitScript(() => {
      window.__r339Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r339Unhandled.push(String(ev.reason || 'unhandledrejection'));
      });
      try {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch { /* ignore */ }
    });

    await use(page);

    try {
      const list = await page.evaluate(() => window.__r339Unhandled || []);
      unhandledRejections.push(...list);
    } catch { /* ignore */ }

    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '宿主页运行期间不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '宿主页不得出现未处理 Promise 拒绝').toEqual([]);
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

export async function bootApp(page, { cleanStorage = false, initStorage = null } = {}) {
  await stubNoiseEndpoints(page);
  _bootSeq += 1;
  const seedKey = `__r339_boot_${_bootSeq}_${Date.now()}`;
  await page.addInitScript(({ doClean, init, key }) => {
    try {
      if (!sessionStorage.getItem(key)) {
        if (doClean) localStorage.clear();
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        if (init) {
          for (const [k, v] of Object.entries(init)) {
            if (v === null || v === undefined) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
        sessionStorage.setItem(key, '1');
      }
    } catch { /* ignore */ }
  }, { doClean: cleanStorage, init: initStorage, key: seedKey });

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

export async function openSession(page, keyword, { wsName = 'ws-repo', cleanStorage = false, initStorage = null } = {}) {
  await bootApp(page, { cleanStorage, initStorage });
  if (wsName) {
    await expandWorkspace(page, wsName);
  }
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(targetRow, `侧栏须列出预置会话 ${keyword}`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
  await expect(chatTextarea(page), '加载会话后主聊天输入框须可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

export async function switchSession(page, keyword, wsName) {
  if (wsName) {
    await expandWorkspace(page, wsName);
  }
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: keyword }).first();
  await expect(targetRow, `侧栏须可见目标会话 ${keyword}`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
  await expect(chatTextarea(page)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(200);
}

export function chatTextarea(page) {
  return page.locator('[data-cgui="composer"] textarea, main textarea, textarea[placeholder*="输入"], textarea[placeholder*="发送"]').last();
}

export function rightPanel(page) {
  return page.locator('[data-testid="right-panel-shell"]').first();
}

export async function openFilesPanel(page) {
  const fbBtn = page.locator('[data-testid="panel-nav-files"], [data-testid="quick-panel-files"], button[title^="文件浏览器"]').first()
    .or(page.getByRole('button', { name: /^文件浏览器|^文件$/ }).first());
  await expect(fbBtn, '左侧快捷面板须可见「文件浏览器」入口').toBeVisible({ timeout: 15_000 });
  const pressed = await fbBtn.getAttribute('aria-pressed');
  const alreadyHasTree = await rightPanel(page).getByText('src', { exact: true }).first().isVisible().catch(() => false);
  if (pressed !== 'true' && !alreadyHasTree) {
    await fbBtn.click();
    await page.waitForTimeout(200);
  }
  await expect(rightPanel(page), '右侧文件面板须展开可见').toBeVisible({ timeout: 10_000 });
  return rightPanel(page);
}

export async function openFileInExplorer(page, folderName, fileName) {
  const panel = rightPanel(page);
  const fileNode = panel.getByText(fileName, { exact: true }).first();
  if (!(await fileNode.isVisible().catch(() => false))) {
    const backBtn = panel.getByRole('button', { name: /返回|文件列表|关闭预览/ }).first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(150);
    }
  }
  if (folderName && !(await fileNode.isVisible().catch(() => false))) {
    const folder = panel.getByText(folderName, { exact: true }).first();
    await expect(folder, `文件树须显示目录 ${folderName}`).toBeVisible({ timeout: 10_000 });
    await folder.click();
    await page.waitForTimeout(150);
  }
  await expect(fileNode, `文件树须显示目标文件 ${fileName}`).toBeVisible({ timeout: 10_000 });
  await fileNode.click();
  await page.waitForTimeout(250);
  return panel;
}

export async function openArtifactsPanel(page) {
  const headerBtn = page.locator('[data-testid="session-artifacts-btn"]').first();
  if (await headerBtn.isVisible().catch(() => false)) {
    await headerBtn.click();
  } else {
    const moreBtn = page.getByRole('button', { name: /展开其余工具|更多/ }).first();
    if (await moreBtn.isVisible().catch(() => false)) await moreBtn.click();
    await page.getByRole('button', { name: /会话产物|产物/ }).first().click();
  }
  const artPanel = page.locator('[data-testid="artifacts-panel"]').first();
  await expect(artPanel, '产物抽屉须展开可见').toBeVisible({ timeout: 10_000 });
  return artPanel;
}

export async function openSettingsPanel(page) {
  const search = page.locator('input[data-testid="settings-search"], [data-testid="settings-search"] input').first();
  if (await search.isVisible().catch(() => false)) return search;
  const btn = page.locator('[data-cgui="settings-btn"]').first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click();
  } else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
  }
  await expect(search, '设置面板须打开并展示搜索框 [data-testid="settings-search"]').toBeVisible({ timeout: 12_000 });
  return search;
}

export function parseCssRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

export async function sampleElementColorAndBox(locator) {
  return locator.evaluate((el) => {
    const normalize = (c) => {
      const cvs = document.createElement('canvas');
      cvs.width = 1;
      cvs.height = 1;
      const ctx = cvs.getContext('2d');
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0,0,0,0)';
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      display: cs.display,
      color: normalize(cs.color),
      bg: normalize(cs.backgroundColor),
      borderTopWidth: parseFloat(cs.borderTopWidth) || 0,
      borderLeftWidth: parseFloat(cs.borderLeftWidth) || 0,
      borderRadius: parseFloat(cs.borderTopLeftRadius) || 0,
      textDecorationLine: cs.textDecorationLine,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height, left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    };
  });
}

export async function selectTextInElement(el) {
  await el.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
}
