// r325b-html-replica-ui-and-settings 公共黑盒工具（纯颜色数学、公开 DOM/ARIA 交互与端口隔离守卫，不导入任何项目源码）
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';

export const BASE_URL = process.env.R325B_BASE_URL || 'http://127.0.0.1:6711';
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

export const ALL_26_THEME_FAMILIES = [
  { id: 'default', label: '默认' },
  { id: 'opencode', label: '炭橘' },
  { id: 'claude', label: '暖陶' },
  { id: 'wechat', label: '青碧' },
  { id: 'skyline', label: '晴空' },
  { id: 'tokyonight', label: 'Tokyo Night' },
  { id: 'nord', label: 'Nord' },
  { id: 'rosepine', label: 'Rosé Pine' },
  { id: 'catppuccin', label: 'Catppuccin' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'kanagawa', label: 'Kanagawa' },
  { id: 'everforest', label: 'Everforest' },
  { id: 'solarized', label: 'Solarized' },
  { id: 'github', label: '素笺' },
  { id: 'flexoki', label: 'Flexoki' },
  { id: 'porcelain-teal', label: '青瓷静石' },
  { id: 'indigo-studio', label: '靛青工坊' },
  { id: 'moss-pine', label: '松烟苔绿' },
  { id: 'vermilion-ink', label: '绯砂赤墨' },
  { id: 'amber-slate', label: '琥珀黑金' },
  { id: 'mist-plum', label: '雾梅烟紫' },
  { id: 'glacier-cobalt', label: '冰川钴蓝' },
  { id: 'titanium-mono', label: '钛灰无彩' },
  { id: 'espresso-copper', label: '焙铜暖啡' },
  { id: 'glass', label: '玻璃拟态(经典)' },
];

export const RESTORED_11_CLASSIC_THEMES = ALL_26_THEME_FAMILIES.slice(5, 16);

export const BRIGHT_ACCENT_5_DARK_THEMES = [
  { id: 'tokyonight', label: 'Tokyo Night' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'kanagawa', label: 'Kanagawa' },
  { id: 'github', label: '素笺' },
];

export const ALL_14_PANEL_LABELS = [
  '文件浏览器',
  '工具 MCP',
  '技能管理',
  '扩展市场',
  '内置终端',
  '文件审查',
  '用量统计',
  '自定义 Agent',
  '记忆指令',
  '子代理监控',
  '进程管理',
  '生图工具',
  '定时自动化',
  '会话产物',
];

export const EXPECTED_7_SETTINGS_TABS = [
  { key: 'general', label: '常规' },
  { key: 'session', label: '会话' },
  { key: 'permissions', label: '权限' },
  { key: 'hooks', label: 'Hooks' },
  { key: 'network', label: '远程' },
  { key: 'env', label: '环境' },
  { key: 'advanced', label: '高级' },
];

export function assertIsolatedRuntime() {
  const u = new URL(BASE_URL);
  if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
    throw new Error(`拒绝非本机环回地址 BASE_URL=${BASE_URL}`);
  }
  const port = Number(u.port || 80);
  if (PROTECTED_PORTS.has(port) || port < 6711 || port > 6739) {
    throw new Error(`拒绝受保护或越界端口 port=${port}（仅允许 6711-6739）`);
  }
}

let _manifest = null;
export function getManifest() {
  if (_manifest) return _manifest;
  const p = process.env.R325B_MANIFEST;
  if (!p || !fs.existsSync(p)) {
    throw new Error(`缺少 R325B_MANIFEST=${p || ''}，请通过 run.sh 启动`);
  }
  _manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  return _manifest;
}

export async function apiJson(method, pathname, body = undefined) {
  assertIsolatedRuntime();
  const headers = {};
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(`${BASE_URL}${pathname}`, init);
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, json, text };
}

export const test = base.extend({
  page: async ({ page }, use) => {
    assertIsolatedRuntime();
    const pageErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    await page.addInitScript(() => {
      window.__r325bUnhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r325bUnhandled.push(String(ev.reason || 'unhandledrejection'));
      });
    });
    await use(page);
    try {
      const rej = await page.evaluate(() => window.__r325bUnhandled || []);
      unhandledRejections.push(...rej);
    } catch {}
    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
  },
});
export { expect };

// ───────── 独立 sRGB / WCAG 2.1 色彩数学 ─────────
export function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

export function compositeOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

export function relLum(c) {
  const ch = (v) => {
    const x = Math.max(0, Math.min(1, v / 255));
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

export function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function toHex({ r, g, b }) {
  const h = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function resolveEffectiveBg(chainStrs, fallback = { r: 255, g: 255, b: 255, a: 1 }) {
  let acc = fallback;
  for (let i = chainStrs.length - 1; i >= 0; i -= 1) {
    const c = parseRgba(chainStrs[i]);
    if (c.a > 0.001) acc = compositeOver(c, acc);
  }
  return acc;
}

export async function normalizeColorInPage(page, colorExpr) {
  return page.evaluate((c) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1;
    cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
  }, colorExpr);
}

export async function measureContrast(locator) {
  const data = await locator.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1;
    cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000000';
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const cs = getComputedStyle(el);
    const chain = [];
    for (let cur = el; cur; cur = cur.parentElement) {
      chain.push(norm(getComputedStyle(cur).backgroundColor));
    }
    return {
      fg: norm(cs.color),
      selfBg: norm(cs.backgroundColor),
      chain,
      opacity: parseFloat(cs.opacity),
    };
  });
  const bg = resolveEffectiveBg(data.chain);
  const fgRaw = parseRgba(data.fg);
  const fg = compositeOver({ ...fgRaw, a: fgRaw.a * (Number.isFinite(data.opacity) ? data.opacity : 1) }, bg);
  return {
    fg,
    bg,
    selfBg: parseRgba(data.selfBg),
    ratio: contrastRatio(fg, bg),
    fgHex: toHex(fg),
    bgHex: toHex(bg),
  };
}

// ───────── 公开页面交互助手 ─────────
export async function stubUpdateEndpoints(page) {
  await page.route('**/api/version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '0.3.325', latestVersion: '0.3.325', hasUpdate: false, localBuild: false, assets: [] }),
  }));
  await page.route('**/api/claude-version-check', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ currentVersion: '2.1.358', latestVersion: '2.1.358', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false }),
  }));
  await page.route('**/api/claude-update/status', (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'idle', running: false, log: [] }),
  }));
}

export async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了', '以后再说']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

let _openHomeSeedSeq = 0;

export async function openHome(page, { initStorage = null, cleanStorage = false, skipStubUpdates = false, keepTour = false } = {}) {
  if (!skipStubUpdates) {
    await stubUpdateEndpoints(page);
  }
  _openHomeSeedSeq += 1;
  const seedToken = `r325b-seed-${_openHomeSeedSeq}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await page.addInitScript(({ init, doClean, token, shouldKeepTour }) => {
    try {
      const doneKey = `__r325b_seeded_${token}`;
      if (!sessionStorage.getItem(doneKey)) {
        if (doClean) localStorage.clear();
        if (!shouldKeepTour) localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
        if (init) {
          for (const [k, v] of Object.entries(init)) {
            if (v === null || v === undefined) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
        sessionStorage.setItem(doneKey, '1');
      }
    } catch {}
  }, { init: initStorage, doClean: cleanStorage, token: seedToken, shouldKeepTour: keepTour });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-cgui="topbar-mobile"], button[aria-label="打开会话列表菜单"], [data-cgui="home-input"]').first(),
    '应用首屏应完成挂载',
  ).toBeVisible({ timeout: 20_000 });
  if (!keepTour) await dismissOverlays(page);
}

export async function ensureProjectExpanded(page, workspaceName = 'r325b-ws-alpha') {
  const escaped = workspaceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRe = new RegExp(`(^|\\s)${escaped}(\\s|$)`);
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: exactRe }).first();
  await expect(projRow, `侧栏应显示工作区 ${workspaceName}`).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  return projRow;
}

export async function openSessionByPattern(page, namePattern, { workspaceName = 'r325b-ws-alpha', ...homeOpts } = {}) {
  await openHome(page, homeOpts);
  const isMobile = (page.viewportSize()?.width ?? 1440) < 768;
  if (isMobile) {
    const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
    await expect(mobileMenu, '移动端顶栏应显示「打开会话列表菜单」按钮').toBeVisible({ timeout: 10_000 });
    await mobileMenu.click();
    await page.waitForTimeout(250);
    const wsEntry = page.getByRole('button', { name: '会话与工作区' }).first();
    if (await wsEntry.isVisible().catch(() => false)) {
      await wsEntry.click();
      await page.waitForTimeout(200);
    }
  }
  await ensureProjectExpanded(page, workspaceName);
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: namePattern }).first();
  await expect(sessRow, `侧栏应出现匹配 ${namePattern} 的会话`).toBeVisible({ timeout: 15_000 });
  await sessRow.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '会话输入区应加载可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
  return sessRow;
}

export async function openMainSession(page, opts = {}) {
  await openSessionByPattern(page, /R325B_MAIN_SESSION/, opts);
  await expect(page.locator('.markdown-content').first(), '主会话助手正文应可见').toBeVisible({ timeout: 15_000 });
}

export async function openAppearancePopover(page, tabName) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '外观弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    await pop.getByRole('tab', { name: tabName, exact: true }).click();
    await page.waitForTimeout(120);
  }
  return pop;
}

export async function closeAppearancePopover(page) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (await pop.isVisible().catch(() => false)) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await page.waitForTimeout(100);
  }
}

export async function switchTheme(page, modeLabel, familyLabel) {
  const pop = await openAppearancePopover(page, '配色');
  if (modeLabel) {
    await pop.getByRole('button', { name: modeLabel, exact: true }).click();
    await page.waitForTimeout(60);
  }
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).click();
    await page.waitForTimeout(90);
  }
  await closeAppearancePopover(page);
}

export async function ensureDevSkinsEnabled(page) {
  await openAppearancePopover(page, '皮肤');
  const section = page.locator('[data-cgui-skin-section]');
  await expect(section, '外观→皮肤页应挂载 [data-cgui-skin-section]').toBeVisible({ timeout: 10_000 });
  const toggle = section.locator('input[type="checkbox"]').first();
  if (await toggle.isVisible().catch(() => false)) {
    if (!(await toggle.isChecked())) {
      await toggle.click({ force: true });
      const confirm = page.getByRole('dialog').getByRole('button', { name: '我明白,启用', exact: true });
      await expect.poll(async () => {
        if (await confirm.isVisible().catch(() => false)) return 'confirm';
        if (await toggle.isChecked().catch(() => false)) return 'checked';
        return 'wait';
      }, { timeout: 10_000 }).not.toBe('wait');
      if (await confirm.isVisible().catch(() => false)) {
        await confirm.click();
        await page.waitForTimeout(150);
      }
      await openAppearancePopover(page, '皮肤');
    }
  }
  return section;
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
  await expect(search, '设置面板应成功打开并呈现搜索框 [data-testid="settings-search"]').toBeVisible({ timeout: 12_000 });
  return search;
}

export async function selectSplitCount(page, n) {
  const trigger = page.locator('[data-testid="pane-count"]').first();
  if (await trigger.isVisible().catch(() => false)) {
    await trigger.click();
    const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click();
      await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 8_000 });
      return;
    }
  }
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(dlg).toBeVisible({ timeout: 5_000 });
  await dlg.getByRole('button', { name: String(n), exact: true }).click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 8_000 });
}

export async function assertNoHorizontalOverflow(page, label = '') {
  const diff = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(diff, `${label ? `${label} ` : ''}不得出现横向溢出，实测超出 ${diff}px`).toBeLessThanOrEqual(2);
}
