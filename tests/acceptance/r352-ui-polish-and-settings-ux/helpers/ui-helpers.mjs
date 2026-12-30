// r352-ui-polish-and-settings-ux 纯黑盒 Playwright UI 公共助手（零内部模块导入，零内部层 Mock）
import { test as base, expect } from '@playwright/test';

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;

export const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

export const OLD_BRAND_RE = /\bCC-GUI\b|\bcc-gui\b|\bccgui\b/i;
// 覆盖全部界面可见 Emoji（排除纯数学符号/箭头/几何符）
export const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

// r362 居中设置中心 6 组 18 项中文名称（集成组新增独立「浏览器」，位于「扩展」与「电脑操控」之间）
export const ALL_18_SETTINGS_LABELS = [
  '常规', '外观', '通知', '快捷键',
  'Provider', '用量', '会话与记忆', '自定义 Agent',
  '扩展', '浏览器', '电脑操控', '自动化与远程',
  '权限', 'Hooks 与 Git', '环境与进程',
  '数据与归档', '项目配置',
  '关于',
];
export const ALL_17_SETTINGS_LABELS = ALL_18_SETTINGS_LABELS;

const expectedConsoleAllowMap = new WeakMap();

export function allowExpectedConsoleError(page, pattern) {
  let list = expectedConsoleAllowMap.get(page);
  if (!list) {
    list = [];
    expectedConsoleAllowMap.set(page, list);
  }
  list.push(pattern);
}

export function urlMatchesPath(url, pathname) {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?:\\?|$)`).test(String(url || ''));
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const consoleErrors = [];
    const unhandledRejections = [];
    const nativeDialogs = [];

    page.on('pageerror', (err) => {
      const msg = String((err && err.message) || err);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      pageErrors.push(msg);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (WEBKIT_NAV_ABORT_NOISE.test(text)) return;
      const allowed = expectedConsoleAllowMap.get(page) || [];
      if (allowed.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });

    await page.addInitScript(() => {
      window.__r352Unhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        const msg = String(ev?.reason?.message || ev?.reason || 'unhandledrejection');
        if (/due to access control checks/i.test(msg)) return;
        window.__r352Unhandled.push(msg);
      });
    });

    await use(page);

    try {
      const rej = await page.evaluate(() => window.__r352Unhandled || []);
      unhandledRejections.push(...rej);
    } catch { /* 页面已关闭 */ }

    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandledRejections, '页面不得出现未处理 Promise 拒绝').toEqual([]);
    expect(consoleErrors, '页面不得出现未预期控制台报错 (console.error)').toEqual([]);
  },
});

export { expect };

let bootSeq = 0;

export async function bootApp(page, baseURL, {
  cleanStorage = true,
  initStorage = null,
  stubUpdates = true,
  keepTour = false,
  skipDismissApi = false,
} = {}) {
  if (!skipDismissApi) {
    await fetch(`${baseURL}/api/onboarding/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dismiss' }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => {});
  }

  if (stubUpdates) {
    await page.route((url) => urlMatchesPath(url.toString(), '/api/version-check'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ currentVersion: '0.3.352', latestVersion: '0.3.352', hasUpdate: false, localBuild: false, assets: [] }),
    }));
    await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-version-check'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        currentVersion: '2.1.358',
        latestVersion: '2.1.358',
        hasUpdate: false,
        installed: true,
        method: 'native',
        path: '/usr/local/bin/claude',
        updateCommand: 'claude upgrade',
        updateChannel: 'native',
        crossChannel: false,
      }),
    }));
    await page.route((url) => urlMatchesPath(url.toString(), '/api/claude-update/status'), (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'idle', running: false, log: [] }),
    }));
  }

  bootSeq += 1;
  const seedTag = `__r352_seed_${bootSeq}_${Date.now()}`;
  await page.addInitScript(({ clean, init, tag, keep }) => {
    try {
      if (!sessionStorage.getItem(tag)) {
        sessionStorage.setItem(tag, '1');
        if (clean) localStorage.clear();
        if (!keep) {
          localStorage.setItem('cgui-tour-seen', '1');
          localStorage.setItem('cgui-guide-done', '1');
          localStorage.setItem('cgui_guide_tour_done', '1');
          localStorage.setItem('cgui-onboarding-dismissed', '1');
        }
        localStorage.setItem('cgui-env-dismissed', '1');
        if (init && typeof init === 'object') {
          for (const [k, v] of Object.entries(init)) {
            if (v === null || v === undefined) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
      }
    } catch { /* 忽略 */ }
  }, { clean: cleanStorage, init: initStorage, tag: seedTag, keep: keepTour });

  await page.goto(`${baseURL}/`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.locator('[data-cgui="topbar"], [data-testid="home-focus-shell"], [data-cgui="project-row"], button[aria-label="打开会话列表菜单"]').first(),
    '应用首屏须完成挂载',
  ).toBeVisible({ timeout: 20_000 });
}

export async function ensureProjectExpanded(page, workspaceName = null) {
  const projRow = workspaceName
    ? page.locator('[data-cgui="project-row"]').filter({ hasText: workspaceName }).first()
    : page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, `侧栏须显示工作区 ${workspaceName || '(首个)'}`).toBeVisible({ timeout: 15_000 });
  const expanded = await projRow.getAttribute('aria-expanded');
  if (expanded === 'false') {
    await projRow.click();
  }
  return projRow;
}

export async function openSessionByTitle(page, titleText, { workspaceName = null, waitText = null } = {}) {
  await ensureProjectExpanded(page, workspaceName);
  const row = page.locator('[data-cgui="session-row"]').filter({ hasText: titleText }).first();
  await expect(row, `展开工作区后须显示会话「${titleText}」`).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '打开会话后输入区须可见').toBeVisible({ timeout: 15_000 });
  if (waitText) {
    await expect(page.getByText(waitText).first(), `会话正文须包含「${waitText}」`).toBeVisible({ timeout: 15_000 });
  }
  return row;
}

export async function openNewChatHome(page) {
  const newChatBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /新建对话/ }).first();
  await expect(newChatBtn, '左侧栏须存在「新建对话」按钮').toBeVisible({ timeout: 10_000 });
  await newChatBtn.click();
  const shell = page.getByTestId('home-focus-shell').first();
  await expect(shell, '点击新建对话须进入新建对话首页 [data-testid="home-focus-shell"]').toBeVisible({ timeout: 12_000 });
  return shell;
}

export async function openSettingsModal(page, labelOrTabId = null) {
  const panel = page.getByTestId('settings-modal-panel').first();
  const alreadyOpen = await panel.count() > 0 && await panel.isVisible();
  if (!alreadyOpen) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左下角底栏须可见').toBeVisible({ timeout: 10_000 });
    const btn = footer.getByRole('button', { name: /设置/ }).first();
    await expect(btn, '左下角「设置」按钮须可见').toBeVisible({ timeout: 8_000 });
    await btn.click();
    await expect(panel, '居中悬浮设置面板 [data-testid="settings-modal-panel"] 须可见').toBeVisible({ timeout: 12_000 });
  }
  if (labelOrTabId) {
    await openSettingsCategory(panel, labelOrTabId);
  }
  return panel;
}

export async function openSettingsCategory(panel, labelOrTabId) {
  const byTestId = panel.getByTestId(`settings-tab-${labelOrTabId}`).first();
  if ((await byTestId.count()) > 0 && (await byTestId.isVisible().catch(() => false))) {
    await byTestId.click();
    return byTestId;
  }
  const byText = panel.locator('[data-testid^="settings-tab-"], nav button, aside button')
    .filter({ hasText: new RegExp(`^\\s*${labelOrTabId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })
    .first();
  await expect(byText, `设置左侧导航须包含分类「${labelOrTabId}」`).toBeVisible({ timeout: 8_000 });
  await byText.click();
  return byText;
}

export async function closeSettingsModal(page) {
  const panel = page.getByTestId('settings-modal-panel').first();
  const closeBtn = panel.getByTestId('settings-close-btn').first();
  await expect(closeBtn, '设置右上关闭按钮须可见').toBeVisible({ timeout: 8_000 });
  await closeBtn.click();
  await expect(panel, '设置面板关闭后须卸载/隐藏').toBeHidden({ timeout: 8_000 });
}

export async function openAppearancePopover(page, tabName = null) {
  const btn = page.locator('[data-cgui="theme-btn"]').first();
  await expect(btn, '顶栏「外观」按钮须可见').toBeVisible({ timeout: 10_000 });
  const tablist = page.locator('[role="tablist"]').filter({ has: page.getByRole('tab', { name: '界面', exact: true }) }).first();
  const isOpen = await tablist.count() > 0 && await tablist.isVisible();
  if (!isOpen) {
    await btn.click();
    await expect(tablist, '顶栏「外观 ⌄」弹层四选项卡须可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    const tab = tablist.getByRole('tab', { name: tabName, exact: true }).first();
    await expect(tab, `外观弹层选项卡「${tabName}」须可见`).toBeVisible({ timeout: 6_000 });
    await tab.click();
  }
  return tablist.locator('..');
}

/** 通过左栏快捷工具区打开任意 12 项功能之一（若在「更多」中则自动先展开「更多」）。 */
export async function clickQuickTool(page, label) {
  const zone = page.getByTestId('sidebar-quick-panels').first();
  await expect(zone, '左侧栏快捷工具区须可见').toBeVisible({ timeout: 10_000 });
  const exactRe = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z\\u4e00-\\u9fff])`);
  let btn = zone.locator('button').filter({ hasText: exactRe }).first();
  if (!(await btn.isVisible().catch(() => false))) {
    const moreBtn = page.getByTestId('quick-panels-more').first()
      .or(zone.getByRole('button', { name: /^更多/ }).first());
    if (await moreBtn.isVisible().catch(() => false)) {
      await moreBtn.click();
    }
    btn = zone.locator('button').filter({ hasText: exactRe }).first()
      .or(page.locator('[data-testid^="more-panel-"]').filter({ hasText: exactRe }).first());
  }
  await expect(btn, `左栏快捷工具区须可见「${label}」入口`).toBeVisible({ timeout: 8_000 });
  await btn.click();
  return btn;
}

export async function measureBox(locator, label = 'element') {
  await expect(locator, `${label} 须可见后测量坐标`).toBeVisible({ timeout: 10_000 });
  const box = await locator.boundingBox();
  expect(box, `${label} 须返回有效 boundingBox`).toBeTruthy();
  return box;
}

export function assertZeroShift(before, after, label, { maxDelta = 0.05 } = {}) {
  const dx = Math.abs(after.x - before.x);
  const dy = Math.abs(after.y - before.y);
  expect(dy, `${label}: 垂直位移 Δy 须为 0px，实测 ${dy.toFixed(3)}px (before=${before.y}, after=${after.y})`).toBeLessThanOrEqual(maxDelta);
  expect(dx, `${label}: 水平位移 Δx 须为 0px，实测 ${dx.toFixed(3)}px (before=${before.x}, after=${after.x})`).toBeLessThanOrEqual(maxDelta);
}

export async function dispatchImeKey(locator, key, variant = 'isComposing') {
  await locator.focus();
  await locator.evaluate((el, { k, v }) => {
    const init = {
      key: v === 'process' ? 'Process' : k,
      code: k === 'Enter' ? 'Enter' : 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: v === 'isComposing',
    };
    const ev = new KeyboardEvent('keydown', init);
    if (v === 'keyCode229') {
      Object.defineProperty(ev, 'keyCode', { value: 229 });
      Object.defineProperty(ev, 'which', { value: 229 });
    } else if (v === 'isComposing') {
      Object.defineProperty(ev, 'isComposing', { value: true });
    }
    el.dispatchEvent(ev);
  }, { k: key, v: variant });
}

export async function assertNoHorizontalOverflow(page, label = '') {
  const diff = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(diff, `${label ? `${label}: ` : ''}不得出现横向溢出，实测超出 ${diff}px`).toBeLessThanOrEqual(2);
}

export function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

export async function stopAllActiveChats(baseURL) {
  const r = await fetch(`${baseURL}/api/agents/active`).then((res) => res.json()).catch(() => null);
  const agents = Array.isArray(r?.agents) ? r.agents : [];
  for (const a of agents) {
    if (a?.kind === 'chat-process' && a.pid !== undefined && a.pid !== null) {
      await fetch(`${baseURL}/api/chat/${encodeURIComponent(String(a.pid))}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hard: true, allTasks: true }),
      }).catch(() => {});
    }
  }
}

export async function selectSplitCount(page, n) {
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await expect(splitBtn, '顶栏「分屏」按钮须可见').toBeVisible({ timeout: 10_000 });
  await splitBtn.click();
  const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
  if (await opt.count() > 0) {
    await expect(opt).toBeVisible({ timeout: 6_000 });
    await opt.click();
  } else {
    const dlg = page.getByRole('dialog').filter({ hasText: /分屏/ }).first();
    await expect(dlg).toBeVisible({ timeout: 6_000 });
    await dlg.getByRole('button', { name: String(n), exact: true }).first().click();
  }
  await expect(page.getByTestId('pane'), `分屏窗格数须为 ${n}`).toHaveCount(n, { timeout: 10_000 });
}

export async function waitImgDecoded(imgLocator, label = 'img', timeoutMs = 12_000) {
  await expect(imgLocator, `${label} 须可见`).toBeVisible({ timeout: timeoutMs });
  await expect.poll(
    () => imgLocator.evaluate((el) => Boolean(el.complete && el.naturalWidth > 0 && el.naturalHeight > 0)),
    { timeout: timeoutMs, message: `${label} 须成功加载解码（naturalWidth > 0）` },
  ).toBe(true);
}
