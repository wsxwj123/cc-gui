// r374-official-fonts 纯黑盒 Playwright 验收测试（T01–T14，完整覆盖接口文档 §3 全部 14 条行为）
// 唯一依据：.devflow/r374-official-fonts-接口.md（R3 封板版）
// 约束：零内部模块导入、零内部层 Mock、仅通过页面可见交互、计算样式、document.fonts.load、
//       同源 HTTP 响应与 localStorage 公共契约断言。
import { test as base, expect } from '@playwright/test';

const BASE = process.env.R374_BASE_URL || 'http://127.0.0.1:6750';
const LOCAL_URL = new URL(BASE);
const LOCAL_HOST = LOCAL_URL.host;
const LOCAL_ORIGIN = LOCAL_URL.origin;
const ESCAPED_LOCAL_HOST = LOCAL_HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ESCAPED_LOCAL_ORIGIN = LOCAL_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// WebKit 在页面 reload()/导航中止在途同源 /api/ 轮询请求时，会将网络取消上报为 pageerror；
// Playwright 拆解 WebKit 异常时可能把 http: 归入 err.name，使 err.message 以 /<host>/api/... 开头。
// 仅在 WebKit 且严格匹配当前同源 127.0.0.1:<port>/api/<非字体路径> 取消文案时过滤，其余异常一律保留。
const WEBKIT_SAME_ORIGIN_API_ABORT_RE = new RegExp(
  `^(?:(?:Fetch API|XMLHttpRequest) cannot load )?(?:${ESCAPED_LOCAL_ORIGIN}|\\/${ESCAPED_LOCAL_HOST})\\/api\\/(?!fonts\\b|system-fonts\\b)[A-Za-z0-9._~/%-]+(?:\\?[A-Za-z0-9._~=&%-]*)? due to access control checks\\.?$`,
  'i',
);
const IS_LOOPBACK_IPV4_ORIGIN = /^https?:\/\/127\.0\.0\.1:\d+$/i.test(LOCAL_ORIGIN);
const READING_FONT_KEY = 'cgui-reading-font';
const FORBIDDEN_FONT_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'use.typekit.net',
  'fonts.adobe.com',
  'cloud.typography.com',
  'fast.fonts.net',
];
const PROPRIETARY_FONT_FILE_RE = /(?:^|[-_/])(sf[-_]?pro|segoe|helvetica|menlo|monaco|consolas|pingfang|microsoft[-_]?yahei|msyh|arial|times[-_]?new[-_]?roman|georgia|apple[-_]?system)(?:[-_.]|$)/i;

const BUILTIN_PRESETS = [
  { key: 'dm-sans', labelRe: /DM Sans/i, firstRe: /^dm sans$/i, category: 'sans' },
  { key: 'system-ui', labelRe: /System UI|系统原生/i, firstRe: /^(system-ui|-apple-system|blinkmacsystemfont|segoe ui)$/i, category: 'sans' },
  { key: 'inter', labelRe: /\bInter\b/i, firstRe: /^inter$/i, category: 'sans' },
  { key: 'google-sans-flex', labelRe: /Google Sans Flex/i, firstRe: /^google sans flex$/i, category: 'sans' },
  { key: 'atkinson', labelRe: /Atkinson Hyperlegible/i, firstRe: /^atkinson hyperlegible/i, category: 'sans' },
  { key: 'newsreader', labelRe: /Newsreader/i, firstRe: /^newsreader$/i, category: 'serif' },
  { key: 'times-new-roman', labelRe: /Times New Roman/i, firstRe: /^times new roman$/i, category: 'serif' },
  { key: 'georgia', labelRe: /\bGeorgia\b/i, firstRe: /^georgia$/i, category: 'serif' },
  { key: 'jetbrains-mono', labelRe: /JetBrains Mono/i, firstRe: /^jetbrains mono$/i, category: 'mono' },
  { key: 'google-sans-code', labelRe: /Google Sans Code/i, firstRe: /^google sans code$/i, category: 'mono' },
];

const NEW_PRESETS = BUILTIN_PRESETS.filter((p) => [
  'system-ui',
  'inter',
  'google-sans-flex',
  'atkinson',
  'google-sans-code',
].includes(p.key));

const test = base.extend({
  page: async ({ page, browserName }, use) => {
    const pageErrors = [];
    page.on('pageerror', (err) => {
      const msg = String((err && err.message) || err);
      if (
        browserName === 'webkit'
        && IS_LOOPBACK_IPV4_ORIGIN
        && WEBKIT_SAME_ORIGIN_API_ABORT_RE.test(msg.trim())
      ) {
        return;
      }
      pageErrors.push(msg);
    });
    await use(page);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

function parseFamilies(stack) {
  return String(stack || '')
    .split(',')
    .map((part) => part.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter(Boolean);
}

function firstFontFamily(stack) {
  return parseFamilies(stack)[0] || '';
}

function isHttpLike(urlStr) {
  return /^(https?|wss?):/i.test(String(urlStr || ''));
}

function hostOf(urlStr) {
  return new URL(urlStr).host;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeMinimalSkinZip(skinName = 'R374测试皮肤') {
  const entries = [
    [
      'skin.json',
      JSON.stringify({
        format: 'cgui-skin/1',
        tier: 2,
        name: skinName,
        light: { vars: { '--color-accent': '#2563EB' } },
        dark: { vars: { '--color-accent': '#60A5FA' } },
      }, null, 2),
    ],
    [
      'skin.css',
      ':root[data-cgui-skin] [data-cgui="topbar"] { box-shadow: inset 0 -1px 0 rgba(37, 99, 235, 0.25); }\n',
    ],
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(content, 'utf8');
    const sum = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralSize = centrals.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

async function stubUpdateEndpoints(page) {
  await page.route('**/api/version-check*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ hasUpdate: false, localBuild: true }),
  }));
  await page.route('**/api/claude-version-check*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ hasUpdate: false, localBuild: true, installed: true }),
  }));
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible()) {
        await btn.click();
        await page.waitForTimeout(80);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function seedBootStorage(page, { initStorage = null, clearFont = true } = {}) {
  await page.addInitScript(({ init, clear }) => {
    localStorage.setItem('cgui-tour-seen', '1');
    localStorage.setItem('cgui-guide-done', '1');
    localStorage.setItem('cgui_guide_tour_done', '1');
    localStorage.setItem('cgui-onboarding-dismissed', '1');
    localStorage.setItem('cgui-env-dismissed', '1');
    if (clear && !sessionStorage.getItem('__r374_font_cleared_once')) {
      sessionStorage.setItem('__r374_font_cleared_once', '1');
      localStorage.removeItem('cgui-reading-font');
    }
    if (init && typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) {
        if (v === null || v === undefined) localStorage.removeItem(k);
        else localStorage.setItem(k, String(v));
      }
    }
  }, { init: initStorage, clear: clearFont && !(initStorage && Object.prototype.hasOwnProperty.call(initStorage, READING_FONT_KEY)) });
}

async function openHome(page, opts = {}) {
  await stubUpdateEndpoints(page);
  if (!opts.skipSeedStorage) {
    await seedBootStorage(page, opts);
  }
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"], [data-cgui="panel-dock"], [data-cgui="home-input"]').first())
    .toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

async function openDemoSession(page, opts = {}) {
  await openHome(page, opts);
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, '侧栏应可见演示项目行').toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: /R374/ }).first();
  await expect(sessRow, '侧栏应可见 R374 演示会话').toBeVisible({ timeout: 15_000 });
  await sessRow.click();
  await expect(page.locator('.markdown-content').first(), '会话正文区应可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

async function openTerminalPanel(page) {
  const existing = page.locator('.xterm').first();
  if (await existing.isVisible()) return existing;
  const quick = page.getByTestId('quick-panel-term').first();
  if (await quick.isVisible()) {
    await quick.click();
  } else {
    const moreBtn = page.getByTestId('quick-panels-more').first()
      .or(page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /^更多/ }).first());
    await expect(moreBtn, '左侧栏应存在「更多」入口以展开终端').toBeVisible({ timeout: 8_000 });
    await moreBtn.click();
    const termItem = page.getByTestId('more-panel-term').first()
      .or(page.locator('[data-testid^="more-panel-"]').filter({ hasText: /^终端$/ }).first())
      .or(page.getByRole('button', { name: /^终端$/ }).first());
    await expect(termItem, '展开「更多」后应可见「终端」入口').toBeVisible({ timeout: 8_000 });
    await termItem.click();
  }
  const xterm = page.locator('.xterm').first();
  await expect(xterm, '内置终端 .xterm 应可见').toBeVisible({ timeout: 12_000 });
  return xterm;
}

async function openAppearancePopover(page, tabName = '字体') {
  const tablist = page.locator('[role="tablist"]').filter({ has: page.getByRole('tab', { name: '字体', exact: true }) }).first();
  if (!(await tablist.isVisible())) {
    const btn = page.locator('[data-cgui="theme-btn"]').first();
    await expect(btn, '顶栏「外观」按钮应可见').toBeVisible({ timeout: 10_000 });
    await btn.click();
    await expect(tablist, '顶栏「外观」弹层选项卡应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    const tab = tablist.getByRole('tab', { name: tabName, exact: true }).first();
    await expect(tab, `外观弹层选项卡「${tabName}」应可见`).toBeVisible({ timeout: 6_000 });
    await tab.click();
    await page.waitForTimeout(100);
  }
  return tablist.locator('..');
}

async function closeAppearancePopover(page) {
  const tablist = page.locator('[role="tablist"]').filter({ has: page.getByRole('tab', { name: '字体', exact: true }) }).first();
  if (await tablist.isVisible()) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(tablist, '外观弹层应已关闭').toBeHidden({ timeout: 6_000 });
  }
}

async function openSettingsAppearance(page, subTab = '字体') {
  const modal = page.getByTestId('settings-modal-panel').first();
  if (!(await modal.isVisible())) {
    const footer = page.getByTestId('sidebar-footer').first();
    await expect(footer, '左侧栏底栏应可见').toBeVisible({ timeout: 10_000 });
    await footer.getByRole('button', { name: /设置/ }).first().click();
    await expect(modal, '设置中心面板应可见').toBeVisible({ timeout: 12_000 });
  }
  await modal.getByTestId('settings-tab-appearance').first().click();
  if (subTab) {
    const tab = modal.getByRole('tab', { name: subTab, exact: true }).first();
    await expect(tab, `设置中心外观页选项卡「${subTab}」应可见`).toBeVisible({ timeout: 8_000 });
    await tab.click();
    await page.waitForTimeout(100);
  }
  return modal;
}

async function closeSettingsModal(page) {
  const modal = page.getByTestId('settings-modal-panel').first();
  await modal.getByTestId('settings-close-btn').first().click();
  await expect(modal, '设置中心面板应关闭').toBeHidden({ timeout: 8_000 });
}

async function switchThemeInPopover(page, modeLabel, familyLabel) {
  const pop = await openAppearancePopover(page, '配色');
  if (modeLabel) {
    await pop.getByRole('button', { name: modeLabel, exact: true }).first().click();
    await page.waitForTimeout(60);
  }
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).first().click();
    await page.waitForTimeout(80);
  }
  await closeAppearancePopover(page);
}

async function getFontRowInfo(container, pattern) {
  return container.evaluate((root, source) => {
    const re = new RegExp(source, 'i');
    const otherNames = [
      /DM Sans/i,
      /System UI|系统原生/i,
      /\bInter\b/i,
      /Google Sans Flex/i,
      /Atkinson Hyperlegible/i,
      /Newsreader/i,
      /Times New Roman/i,
      /\bGeorgia\b/i,
      /JetBrains Mono/i,
      /Google Sans Code/i,
    ].filter((p) => p.source !== re.source);

    const candidates = [...root.querySelectorAll('button, [role="option"], [role="radio"]')];
    const row = candidates.find((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.height > 96) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!re.test(txt)) return false;
      if (otherNames.some((o) => o.test(txt))) return false;
      // 排除仅包含收藏星标图标的小按钮
      if (rect.width < 80) return false;
      return true;
    });
    if (!row) return null;
    const cs = getComputedStyle(row);
    const parent = row.parentElement;
    const favBtn = parent
      ? parent.querySelector('button[aria-label*="收藏"], button[title*="收藏"]')
      : null;
    const rawIcons = [...row.querySelectorAll('svg')].filter((svg) => !svg.closest('button[aria-label*="收藏"], button[title*="收藏"]'));
    return {
      text: (row.textContent || '').replace(/\s+/g, ' ').trim(),
      ariaLabel: row.getAttribute('aria-label') || '',
      ariaPressed: row.getAttribute('aria-pressed'),
      ariaChecked: row.getAttribute('aria-checked'),
      ariaSelected: row.getAttribute('aria-selected'),
      dataSelected: row.getAttribute('data-selected') || row.getAttribute('data-active') || row.getAttribute('data-state'),
      fontFamily: cs.fontFamily,
      fontVariantLigatures: cs.fontVariantLigatures,
      fontWeight: Number(cs.fontWeight) || 400,
      bg: cs.backgroundColor,
      borderColor: cs.borderColor,
      iconCount: rawIcons.length,
      hasCheckIcon: Boolean(row.querySelector('[data-lucide="check"], svg.lucide-check, [data-testid*="check"]')),
      hasFavButton: Boolean(favBtn),
      top: row.getBoundingClientRect().top,
    };
  }, pattern.source);
}

function isRowMarkedSelected(info, baselineInfo = null) {
  if (!info) return false;
  if (info.ariaPressed === 'true' || info.ariaChecked === 'true' || info.ariaSelected === 'true') return true;
  if (info.dataSelected === 'true' || info.dataSelected === 'checked' || info.dataSelected === 'active') return true;
  if (info.hasCheckIcon) return true;
  if (baselineInfo) {
    if (info.iconCount > baselineInfo.iconCount) return true;
    if (info.bg !== baselineInfo.bg) return true;
    if (info.fontWeight > baselineInfo.fontWeight) return true;
  }
  return false;
}

async function clickFontPreset(container, labelRe) {
  const target = container.locator('button, [role="option"], [role="radio"]').filter({ hasText: labelRe }).filter({
    hasNot: container.locator('button[aria-label*="收藏"], button[title*="收藏"]'),
  }).first();
  if (await target.isVisible()) {
    await target.click();
    return;
  }
  const fallback = container.locator('button, [role="option"], [role="radio"]').filter({ hasText: labelRe }).first();
  await expect(fallback, `字体选择器应存在匹配 ${labelRe} 的可点击预设行`).toBeVisible({ timeout: 8_000 });
  await fallback.click();
}

async function getVisiblePresetHits(container) {
  const hits = [];
  for (const preset of BUILTIN_PRESETS) {
    const info = await getFontRowInfo(container, preset.labelRe);
    if (info) hits.push(preset.key);
  }
  return hits;
}

async function getFontSearchInput(container) {
  const input = container.locator('input[type="search"], input[placeholder*="搜索"], input[aria-label*="搜索"], input[type="text"]').first();
  await expect(input, '字体选择器应提供搜索输入框').toBeVisible({ timeout: 8_000 });
  return input;
}

// ───────────────────────── T01–T14：逐条覆盖 B01–B14 ─────────────────────────

test('T01 [B01] 默认态无回归：DM Sans 首项含中文回退、标示默认且选中、未写本地存储', async ({ page }) => {
  await openDemoSession(page, { clearFont: true });
  const defaults = await page.evaluate(() => ({
    bodyFont: getComputedStyle(document.body).fontFamily,
    mdFont: getComputedStyle(document.querySelector('.markdown-content p')).fontFamily,
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    uiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
    stored: localStorage.getItem('cgui-reading-font'),
  }));
  expect(firstFontFamily(defaults.bodyFont), `body 首项应为 DM Sans：${defaults.bodyFont}`).toBe('dm sans');
  expect(firstFontFamily(defaults.mdFont), `正文首项应为 DM Sans：${defaults.mdFont}`).toBe('dm sans');
  expect(firstFontFamily(defaults.readingVar), `--font-reading 首项应为 DM Sans：${defaults.readingVar}`).toBe('dm sans');
  expect(firstFontFamily(defaults.uiVar), `--font-ui 首项应为 DM Sans：${defaults.uiVar}`).toBe('dm sans');
  expect(defaults.mdFont, `正文应含中文无衬线回退：${defaults.mdFont}`).toMatch(/PingFang SC|Microsoft YaHei UI|Hiragino Sans GB|Noto Sans/);
  expect(defaults.stored, '默认未主动选择时不得向 localStorage 写入默认值').toBeNull();

  const pop = await openAppearancePopover(page, '字体');
  const dmInfo = await getFontRowInfo(pop, /DM Sans/i);
  const newsInfo = await getFontRowInfo(pop, /Newsreader/i);
  const interInfo = await getFontRowInfo(pop, /\bInter\b/i);
  expect(dmInfo, '选择器应存在默认无衬线 (DM Sans)').not.toBeNull();
  expect(newsInfo, '选择器应存在衬线 (Newsreader)').not.toBeNull();
  expect(interInfo, '选择器应存在中性现代 (Inter)').not.toBeNull();
  expect(`${dmInfo.text} ${dmInfo.ariaLabel}`, 'DM Sans 行应标示「默认」').toMatch(/默认/);
  expect(`${newsInfo.text} ${newsInfo.ariaLabel}`, 'Newsreader 行不应标示「默认」').not.toMatch(/默认/);
  expect(`${interInfo.text} ${interInfo.ariaLabel}`, 'Inter 行不应标示「默认」').not.toMatch(/默认/);
  expect(isRowMarkedSelected(dmInfo, newsInfo), `DM Sans 应处于选中态：${JSON.stringify({ dmInfo, newsInfo })}`).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem('cgui-reading-font')), '仅打开选择器不应写入默认值').toBeNull();

  // 确认首页同样以 DM Sans 为首项
  await closeAppearancePopover(page);
  const newChatBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /新建对话/ }).first();
  await newChatBtn.click();
  await expect(page.locator('[data-cgui="home-input"]').first()).toBeVisible({ timeout: 10_000 });
  const homeInputFont = await page.locator('[data-cgui="home-input"]').first().evaluate((el) => getComputedStyle(el).fontFamily);
  expect(firstFontFamily(homeInputFont), `首页输入框首项应为 DM Sans：${homeInputFont}`).toBe('dm sans');
});

test('T02 [B02] 5 项新增内置预设逐一切换生效并呈勾选高亮', async ({ page }) => {
  await openDemoSession(page, { clearFont: true });
  const pop = await openAppearancePopover(page, '字体');
  const dmBaseline = await getFontRowInfo(pop, /DM Sans/i);
  expect(dmBaseline, '基线 DM Sans 选项应存在').not.toBeNull();

  for (const preset of NEW_PRESETS) {
    await clickFontPreset(pop, preset.labelRe);
    await page.waitForTimeout(120);

    const rowNow = await getFontRowInfo(pop, preset.labelRe);
    const otherRow = await getFontRowInfo(pop, preset.key === 'inter' ? /Newsreader/i : /\bInter\b/i);
    expect(rowNow, `切换后应仍可读取「${preset.key}」选项`).not.toBeNull();
    expect(isRowMarkedSelected(rowNow, otherRow), `选项「${preset.key}」应呈选中/勾选高亮：${JSON.stringify({ rowNow, otherRow })}`).toBe(true);

    const snapshot = await page.evaluate(() => {
      const fontOf = (sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).fontFamily : null;
      };
      // 字体选择器样张预览：优先专用 data-testid/data-cgui，否则取 tabpanel 内最末非按钮预览段落
      const previewEl = document.querySelector('[data-testid*="font-preview"], [data-cgui*="font-preview"], [data-testid*="sample"]');
      let fallbackPreview = null;
      if (!previewEl) {
        const tabPanel = [...document.querySelectorAll('[role="tabpanel"], [role="dialog"]')].find((el) => /DM Sans/i.test(el.textContent || ''));
        if (tabPanel) {
          const blocks = [...tabPanel.querySelectorAll('div, p, span')].filter((el) => {
            if (el.closest('button, [role="option"], [role="radio"], [role="tablist"]')) return false;
            const rect = el.getBoundingClientRect();
            const txt = (el.textContent || '').trim();
            return rect.width > 80 && rect.height >= 14 && txt.length >= 6 && !/搜索/.test(txt);
          });
          fallbackPreview = blocks[blocks.length - 1] || null;
        }
      }
      const targetPreview = previewEl || fallbackPreview;
      return {
        fontUiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
        fontReadingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
        topbar: fontOf('[data-cgui="theme-btn"]'),
        sidebar: fontOf('[data-cgui="session-row"] span'),
        composer: fontOf('.chat-composer textarea'),
        prose: fontOf('.markdown-content p'),
        preview: targetPreview ? getComputedStyle(targetPreview).fontFamily : null,
      };
    });

    expect(snapshot.topbar, `${preset.key} 应采到顶栏节点`).not.toBeNull();
    expect(snapshot.sidebar, `${preset.key} 应采到侧栏会话行`).not.toBeNull();
    expect(snapshot.composer, `${preset.key} 应采到聊天输入框`).not.toBeNull();
    expect(snapshot.prose, `${preset.key} 应采到对话正文`).not.toBeNull();
    expect(snapshot.preview, `${preset.key} 应采到字体选择器样张预览`).not.toBeNull();

    for (const [area, val] of Object.entries(snapshot)) {
      expect(
        preset.firstRe.test(firstFontFamily(val)),
        `切至 ${preset.key} 后 ${area} 首项应匹配 ${preset.firstRe}，实测：${val}`,
      ).toBe(true);
    }
  }

  // 确认最后选中的 Google Sans Code 在首页也即时生效
  await closeAppearancePopover(page);
  await page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /新建对话/ }).first().click();
  await expect(page.locator('[data-cgui="home-input"]').first()).toBeVisible({ timeout: 10_000 });
  const homeFonts = await page.evaluate(() => ({
    greeting: getComputedStyle(document.querySelector('[data-cgui="home-greeting"]')).fontFamily,
    input: getComputedStyle(document.querySelector('[data-cgui="home-input"]')).fontFamily,
  }));
  expect(firstFontFamily(homeFonts.greeting), `首页标题应跟随 Google Sans Code：${homeFonts.greeting}`).toBe('google sans code');
  expect(firstFontFamily(homeFonts.input), `首页输入框应跟随 Google Sans Code：${homeFonts.input}`).toBe('google sans code');
});

test('T03 [B03] 系统原生 (System UI) 刷新后零额外自定义字体下载', async ({ page }) => {
  await openHome(page, { clearFont: true });
  const pop = await openAppearancePopover(page, '字体');
  await clickFontPreset(pop, /System UI|系统原生/i);
  await page.waitForTimeout(150);
  await closeAppearancePopover(page);

  const saved = await page.evaluate(() => localStorage.getItem('cgui-reading-font'));
  expect(saved, '选择 System UI 后应已持久化').toBeTruthy();

  const fontReqs = [];
  page.on('request', (req) => {
    const url = req.url();
    if (req.resourceType() === 'font' || /\.woff2(\?|$)/i.test(url)) {
      fontReqs.push(url);
    }
  });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"], [data-cgui="home-input"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(2000);

  const extraFonts = fontReqs.filter((u) => /inter|google[-_]?sans|atkinson|newsreader/i.test(u));
  expect(extraFonts, `System UI 刷新后不应请求任何新增或非默认自定义字体：${JSON.stringify(extraFonts)}`).toEqual([]);
  const allowedBaselinePaths = new Set(['/fonts/dmsans-normal-latin.woff2', '/fonts/jetbrainsmono-normal-latin.woff2']);
  const uniquePaths = [...new Set(fontReqs.map((u) => new URL(u).pathname))];
  const unexpectedPaths = uniquePaths.filter((p) => !allowedBaselinePaths.has(p));
  expect(unexpectedPaths, `System UI 刷新后不得产生基线之外的字体下载（允许既有 preload dm-sans 与等宽 jetbrains-mono）：${JSON.stringify(uniquePaths)}`).toEqual([]);

  const bodyStack = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(
    /^(system-ui|-apple-system|blinkmacsystemfont|segoe ui)$/i.test(firstFontFamily(bodyStack)),
    `System UI 计算栈应以系统原生无衬线为首项：${bodyStack}`,
  ).toBe(true);
  expect(bodyStack, `System UI 计算栈应包含中文无衬线回退：${bodyStack}`).toMatch(/PingFang SC|Microsoft YaHei UI|Hiragino Sans GB|Noto Sans/);
});

test('T04 [B04] 衬线中文回退统一升级（Newsreader / Times New Roman / Georgia）', async ({ page }) => {
  await openDemoSession(page, { clearFont: true });
  const selectAndRead = async (labelRe) => {
    const pop = await openAppearancePopover(page, '字体');
    await clickFontPreset(pop, labelRe);
    await page.waitForTimeout(100);
    await closeAppearancePopover(page);
    return page.evaluate(() => ({
      readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
      mdFont: getComputedStyle(document.querySelector('.markdown-content p')).fontFamily,
    }));
  };

  // Newsreader：严格保留 songti sc -> noto serif cjk sc -> source han serif sc -> stsong -> georgia -> serif 顺序
  const nr = await selectAndRead(/Newsreader/i);
  const nrList = parseFamilies(nr.mdFont);
  const expectedOrder = ['newsreader', 'songti sc', 'noto serif cjk sc', 'source han serif sc', 'stsong', 'georgia', 'serif'];
  let cursor = -1;
  for (const name of expectedOrder) {
    const idx = nrList.indexOf(name);
    expect(idx, `Newsreader 计算栈应包含「${name}」，实测：${nr.mdFont}`).toBeGreaterThan(-1);
    expect(idx, `Newsreader 中「${name}」顺序应位于前项之后，实测：${nr.mdFont}`).toBeGreaterThan(cursor);
    cursor = idx;
  }

  // Times New Roman 与 Georgia：首项匹配，含 noto serif cjk sc 与完整中文衬线回退
  for (const [labelRe, expectedFirst] of [
    [/Times New Roman/i, 'times new roman'],
    [/\bGeorgia\b/i, 'georgia'],
  ]) {
    const state = await selectAndRead(labelRe);
    const list = parseFamilies(state.mdFont);
    expect(list[0], `${expectedFirst} 首项不符：${state.mdFont}`).toBe(expectedFirst);
    expect(list, `${expectedFirst} 应包含 Noto Serif CJK SC：${state.mdFont}`).toContain('noto serif cjk sc');
    expect(list.some((f) => ['songti sc', 'source han serif sc', 'stsong', 'simsun'].includes(f)),
      `${expectedFirst} 应包含简体中文衬线回退：${state.mdFont}`).toBe(true);
    expect(list, `${expectedFirst} 应以 serif 兜底：${state.mdFont}`).toContain('serif');
  }
});

test('T05 [B05] 代码块独立性与断外网 JetBrains Mono 真实斜体加载', async ({ page, context }) => {
  await context.route((url) => isHttpLike(url.toString()) && url.host !== LOCAL_HOST, (route) => route.abort('connectionrefused'));
  await openDemoSession(page, { clearFont: true });
  await openTerminalPanel(page);

  const nonMonoPresets = BUILTIN_PRESETS.filter((p) => p.category !== 'mono');
  for (const preset of nonMonoPresets) {
    const pop = await openAppearancePopover(page, '字体');
    await clickFontPreset(pop, preset.labelRe);
    await page.waitForTimeout(80);
    await closeAppearancePopover(page);

    const fonts = await page.evaluate(() => {
      const code = document.querySelector('.markdown-content pre code');
      const inline = document.querySelector('.markdown-content p code');
      const xterm = document.querySelector('.xterm-rows') || document.querySelector('.xterm');
      return {
        code: code ? getComputedStyle(code).fontFamily : '',
        inline: inline ? getComputedStyle(inline).fontFamily : '',
        xterm: xterm ? getComputedStyle(xterm).fontFamily : '',
      };
    });
    expect(fonts.code.toLowerCase(), `${preset.key} 下代码块须保持等宽：${fonts.code}`).toMatch(/jetbrains mono|monospace/);
    expect(fonts.inline.toLowerCase(), `${preset.key} 下行内代码须保持等宽：${fonts.inline}`).toMatch(/jetbrains mono|monospace/);
    expect(fonts.xterm.toLowerCase(), `${preset.key} 下终端须保持等宽：${fonts.xterm}`).toMatch(/jetbrains mono|monospace|menlo|consolas/);
    if (!['jetbrains-mono', 'google-sans-code'].includes(preset.key)) {
      const forbiddenToken = preset.key === 'system-ui' ? 'system-ui' : preset.key.replace(/-/g, ' ');
      expect(fonts.code.toLowerCase(), `${preset.key} 不得污染代码块`).not.toContain(firstFontFamily(forbiddenToken));
    }
  }

  const italicResult = await page.evaluate(async () => {
    const faces = await document.fonts.load('italic 400 14px "JetBrains Mono"');
    const el = [...document.querySelectorAll('em code, code em')].find((n) => (n.textContent || '').includes('italic_mono_sample'));
    const rect = el ? el.getBoundingClientRect() : null;
    return {
      count: faces.length,
      statuses: faces.map((f) => f.status),
      styles: faces.map((f) => f.style),
      sampleVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
      sampleFontStyle: el ? getComputedStyle(el).fontStyle : '',
    };
  });
  expect(italicResult.count, 'JetBrains Mono 斜体应至少加载 1 个字面').toBeGreaterThanOrEqual(1);
  expect(italicResult.statuses.every((s) => s === 'loaded'), `JetBrains Mono 斜体状态应全部 loaded：${JSON.stringify(italicResult)}`).toBe(true);
  expect(italicResult.styles.some((s) => s === 'italic'), `JetBrains Mono 必须命中真实 italic 字面而非合成斜体：${JSON.stringify(italicResult)}`).toBe(true);
  expect(italicResult.sampleVisible, '斜体等宽样本应可见且宽高 > 0').toBe(true);
  expect(italicResult.sampleFontStyle, '斜体等宽样本计算 font-style 应为 italic').toBe('italic');
});

test('T06 [B06] Google Sans Flex 上下文连字抑制与等宽/终端隔离', async ({ page }) => {
  await openDemoSession(page, { clearFont: true });
  await openTerminalPanel(page);

  // 展开外层合并折叠组与内层 Bash 工具卡片，确保可采集工具输出等宽节点（而非仅命令标题）
  const mainArea = page.locator('main').first();
  const toolOutLocator = mainArea.locator('pre, code, .font-mono').filter({ hasText: 'R374_TOOL_OUT', hasNotText: 'printf' });
  if (!(await toolOutLocator.first().isVisible())) {
    const groupBtn = mainArea.getByRole('button', { name: /运行\s*\d+\s*条命令|Bash/i }).first();
    if (await groupBtn.isVisible() && (await groupBtn.getAttribute('aria-expanded')) !== 'true') {
      await groupBtn.click();
      await page.waitForTimeout(150);
    }
    const bashCardBtn = mainArea.getByRole('button', { name: /^Bash\b.*R374_TOOL_OUT/i }).first();
    if (await bashCardBtn.isVisible()) {
      await bashCardBtn.click();
      await page.waitForTimeout(150);
    }
  }
  await expect(
    toolOutLocator.first(),
    '展开工具卡片后应可见 R374_TOOL_OUT 等宽输出节点',
  ).toBeVisible({ timeout: 8_000 });

  const pop = await openAppearancePopover(page, '字体');
  await clickFontPreset(pop, /Google Sans Flex/i);
  await page.waitForTimeout(120);

  // 非代码区（含选择器内预览行）抑制上下文连字，代码/工具输出/终端保持 normal
  const flexAudit = await page.evaluate(() => {
    const lig = (el) => (el ? getComputedStyle(el).fontVariantLigatures : null);
    const tabPanel = [...document.querySelectorAll('[role="tabpanel"], [role="dialog"]')].find((el) => /Google Sans Flex/i.test(el.textContent || ''));
    const pickerRows = tabPanel
      ? [...tabPanel.querySelectorAll('button, [role="option"], [role="radio"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 80 && r.height > 16;
        }).map((el) => ({ text: (el.textContent || '').trim().slice(0, 24), lig: lig(el) }))
      : [];
    const mainRoot = document.querySelector('main') || document;
    const toolOut = [...mainRoot.querySelectorAll('pre, code, .font-mono')].find((el) => {
      const txt = el.textContent || '';
      return txt.includes('R374_TOOL_OUT') && !txt.includes('printf');
    });
    return {
      topbar: lig(document.querySelector('[data-cgui="topbar"]')),
      sidebar: lig(document.querySelector('[data-cgui="sidebar"]')),
      composer: lig(document.querySelector('.chat-composer textarea')),
      prose: lig(document.querySelector('.markdown-content p')),
      pickerRows,
      codeBlock: lig(document.querySelector('.markdown-content pre code')),
      inlineCode: lig(document.querySelector('.markdown-content p code')),
      toolOut: toolOut ? lig(toolOut) : null,
      xterm: lig(document.querySelector('.xterm')),
    };
  });

  expect(flexAudit.topbar, 'Google Sans Flex 下顶栏应关闭上下文连字').toBe('no-contextual');
  expect(flexAudit.sidebar, 'Google Sans Flex 下侧栏应关闭上下文连字').toBe('no-contextual');
  expect(flexAudit.composer, 'Google Sans Flex 下输入框应关闭上下文连字').toBe('no-contextual');
  expect(flexAudit.prose, 'Google Sans Flex 下正文应关闭上下文连字').toBe('no-contextual');
  expect(flexAudit.pickerRows.length, '应采到字体选择器预览行').toBeGreaterThanOrEqual(5);
  for (const row of flexAudit.pickerRows) {
    expect(row.lig, `预览行「${row.text}」应为 no-contextual`).toBe('no-contextual');
  }
  expect(flexAudit.codeBlock, '代码块应保持 normal 连字').toBe('normal');
  expect(flexAudit.inlineCode, '行内代码应保持 normal 连字').toBe('normal');
  expect(flexAudit.xterm, '内置终端应保持 normal 连字').toBe('normal');
  expect(flexAudit.toolOut, '工具卡片等宽代码输出必须可见并命中').not.toBeNull();
  expect(flexAudit.toolOut, 'Google Sans Flex 下工具卡片等宽代码输出应保持正常连字').toBe('normal');

  // 切回默认 DM Sans 与 Inter 后全界面恢复 normal
  for (const resetRe of [/DM Sans/i, /\bInter\b/i]) {
    await clickFontPreset(pop, resetRe);
    await page.waitForTimeout(100);
    const restored = await page.evaluate(() => ({
      topbar: getComputedStyle(document.querySelector('[data-cgui="topbar"]')).fontVariantLigatures,
      sidebar: getComputedStyle(document.querySelector('[data-cgui="sidebar"]')).fontVariantLigatures,
      prose: getComputedStyle(document.querySelector('.markdown-content p')).fontVariantLigatures,
    }));
    expect(restored.topbar, `切回 ${resetRe} 后顶栏应恢复 normal`).toBe('normal');
    expect(restored.sidebar, `切回 ${resetRe} 后侧栏应恢复 normal`).toBe('normal');
    expect(restored.prose, `切回 ${resetRe} 后正文应恢复 normal`).toBe('normal');
  }
});

test('T07 [B07] 中英文大小写不敏感关键词检索与收藏置顶保序持久', async ({ page }) => {
  await openHome(page, { clearFont: true });
  const pop = await openAppearancePopover(page, '字体');
  const search = await getFontSearchInput(pop);

  const checkSearch = async (query, expectedKeys, forbiddenKeys = []) => {
    await search.fill(query);
    await page.waitForTimeout(80);
    const hits = await getVisiblePresetHits(pop);
    for (const k of expectedKeys) {
      expect(hits, `搜索「${query}」应命中 ${k}，实际命中：${JSON.stringify(hits)}`).toContain(k);
    }
    for (const k of forbiddenKeys) {
      expect(hits, `搜索「${query}」不应误中 ${k}，实际命中：${JSON.stringify(hits)}`).not.toContain(k);
    }
  };

  await checkSearch('ANTIGRAVITY', ['google-sans-flex', 'google-sans-code']);
  await checkSearch('codex', ['system-ui', 'inter']);
  await checkSearch('Claude', ['inter', 'atkinson']);
  await checkSearch('无障碍', ['atkinson']);
  await checkSearch('  SF Pro  ', ['system-ui']);
  await checkSearch(
    '衬线',
    ['newsreader', 'times-new-roman', 'georgia'],
    ['dm-sans', 'system-ui', 'inter', 'google-sans-flex', 'atkinson'],
  );
  await checkSearch(
    '无衬线',
    ['dm-sans', 'system-ui', 'inter', 'google-sans-flex', 'atkinson'],
    ['newsreader', 'times-new-roman', 'georgia', 'jetbrains-mono', 'google-sans-code'],
  );

  // 清空检索并收藏 2 项新增预设，校验置顶、保序与刷新持久
  await search.fill('');
  await page.waitForTimeout(80);
  const toggleFav = async (labelRe) => {
    const rowBtn = pop.locator('button, [role="option"], [role="radio"]').filter({ hasText: labelRe }).first();
    await expect(rowBtn, `应可见预设行 ${labelRe}`).toBeVisible();
    const containerRow = rowBtn.locator('xpath=ancestor-or-self::*[.//button[contains(@aria-label,"收藏") or contains(@title,"收藏")]][1]');
    const favBtn = containerRow.locator('button[aria-label*="收藏"], button[title*="收藏"]').first();
    await expect(favBtn, `预设行 ${labelRe} 应提供收藏按钮`).toBeVisible({ timeout: 6_000 });
    await favBtn.click();
    await page.waitForTimeout(80);
  };

  await toggleFav(/\bInter\b/i);
  await toggleFav(/Google Sans Code/i);

  const checkOrder = async (container) => {
    const inter = await getFontRowInfo(container, /\bInter\b/i);
    const gsc = await getFontRowInfo(container, /Google Sans Code/i);
    const dm = await getFontRowInfo(container, /DM Sans/i);
    expect(inter && gsc && dm, '收藏后三项均应可见').toBeTruthy();
    expect(inter.top, '收藏项 Inter 应置顶位于未收藏默认项 DM Sans 之前').toBeLessThan(dm.top);
    expect(gsc.top, '收藏项 Google Sans Code 应置顶位于未收藏默认项 DM Sans 之前').toBeLessThan(dm.top);
    expect(inter.top, '收藏项应按收藏顺序保序（Inter 在 Google Sans Code 之前）').toBeLessThan(gsc.top);
  };

  await checkOrder(pop);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 20_000 });
  const popAfterReload = await openAppearancePopover(page, '字体');
  await checkOrder(popAfterReload);
});

test('T08 [B08] 系统字体去重边界：同名开源字体不重复且 System UI 不误隐 OS 字体', async ({ page }) => {
  const injectedFamilies = [
    'Inter',
    '  "google sans flex"  ',
    'Atkinson Hyperlegible Next',
    'Google Sans Code',
    'DM Sans',
    'Newsreader',
    'JetBrains Mono',
    'SF Pro Text',
    'Segoe UI',
    'R374CustomSysFont',
  ];

  await page.addInitScript((families) => {
    window.queryLocalFonts = async () => families.map((family) => ({
      family,
      fullName: family,
      postscriptName: family.replace(/[^a-zA-Z0-9-]/g, ''),
      style: 'Regular',
      blob: async () => new Blob(),
    }));
  }, injectedFamilies);

  await openHome(page, { clearFont: true });
  const pop = await openAppearancePopover(page, '字体');
  const loadLocalBtn = pop.getByRole('button', { name: /枚举|加载|扫描|显示|全部.*字体|本机.*字体|系统字体/ }).first();
  if (await loadLocalBtn.isVisible()) {
    await loadLocalBtn.click();
  }
  await expect(pop.getByText('R374CustomSysFont').first(), 'queryLocalFonts 桩返回的系统字体列表应已渲染').toBeVisible({ timeout: 10_000 });

  const counts = await pop.evaluate((root) => {
    const countMatches = (re) => {
      const nodes = [...root.querySelectorAll('button, [role="option"], [role="radio"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 80 || r.height <= 0 || r.height > 96) return false;
        return re.test((el.textContent || '').replace(/\s+/g, ' ').trim());
      });
      return nodes.length;
    };
    return {
      inter: countMatches(/\bInter\b(?!\s*Tight)/i),
      googleSansFlex: countMatches(/Google Sans Flex/i),
      atkinson: countMatches(/Atkinson Hyperlegible/i),
      googleSansCode: countMatches(/Google Sans Code/i),
      sfProText: countMatches(/SF Pro Text/i),
      segoeUi: countMatches(/Segoe UI/i),
      custom: countMatches(/R374CustomSysFont/i),
    };
  });

  expect(counts.inter, '同名系统字体 Inter 去重后应仅出现 1 次').toBe(1);
  expect(counts.googleSansFlex, '带引号/空白/小写的 "google sans flex" 去重后应仅出现 1 次').toBe(1);
  expect(counts.atkinson, '同名系统字体 Atkinson Hyperlegible Next 去重后应仅出现 1 次').toBe(1);
  expect(counts.googleSansCode, '同名系统字体 Google Sans Code 去重后应仅出现 1 次').toBe(1);
  expect(counts.sfProText, 'System UI 预设不得误隐藏本机 SF Pro Text').toBe(1);
  expect(counts.segoeUi, 'System UI 预设不得误隐藏本机 Segoe UI').toBe(1);
  expect(counts.custom, '自定义测试系统字体应正常显示 1 次').toBe(1);
});

test('T09 [B09] 首屏零冗余预加载与按需懒加载', async ({ page, browserName }) => {
  const preloadWarnings = [];
  const fontReqsBeforePicker = [];
  page.on('console', (msg) => {
    if (msg.type() === 'warning' || msg.type() === 'error') {
      const txt = msg.text();
      if (/preload/i.test(txt) && /not used|unused/i.test(txt)) preloadWarnings.push(txt);
    }
  });
  page.on('request', (req) => {
    if (req.resourceType() === 'font' || /\.woff2(\?|$)/i.test(req.url())) {
      fontReqsBeforePicker.push(req.url());
    }
  });

  await openHome(page, { clearFont: true });
  await page.waitForTimeout(3000);

  const htmlResp = await fetch(`${BASE}/`);
  expect(htmlResp.status).toBe(200);
  const html = await htmlResp.text();
  for (const host of FORBIDDEN_FONT_HOSTS) {
    expect(html.includes(host), `入口 HTML 不得包含外网字体域名 ${host}`).toBe(false);
  }

  const preloads = await page.evaluate(() => [...document.querySelectorAll('head link[rel="preload"][as="font"]')].map((el) => ({
    href: el.getAttribute('href') || '',
    crossorigin: el.getAttribute('crossorigin'),
  })));
  expect(preloads.length, `首屏应严格只有 1 条字体 preload（仅 DM Sans），实测：${JSON.stringify(preloads)}`).toBe(1);
  expect(/dm[-_]?sans/i.test(preloads[0].href) && /\.woff2(\?|$)/i.test(preloads[0].href),
    `唯一 preload 应指向 DM Sans woff2，实测：${JSON.stringify(preloads[0])}`).toBe(true);
  expect(preloads[0].crossorigin, '字体 preload 应带 crossorigin 属性').not.toBeNull();
  expect(/inter|google[-_]?sans|atkinson|newsreader/i.test(preloads[0].href), '禁止预加载新增或衬线字体').toBe(false);

  const extraFontReqs = fontReqsBeforePicker.filter((u) => /inter|google[-_]?sans|atkinson|newsreader/i.test(u));
  expect(extraFontReqs, `未打开字体选择器前不得请求任何新增字体文件：${JSON.stringify(extraFontReqs)}`).toEqual([]);
  // WebKit 在中文默认首页下对既有 Latin preload（dmsans-normal-latin.woff2）固有产生未使用告警；仅放行该精确条目，其余字体零容忍
  const unexpectedPreloadWarnings = browserName === 'webkit'
    ? preloadWarnings.filter((w) => !/\/fonts\/dmsans-normal-latin\.woff2\b/i.test(w))
    : preloadWarnings;
  expect(unexpectedPreloadWarnings, `控制台不应有未使用 preload 警告（browser=${browserName}）：${JSON.stringify(preloadWarnings)}`).toEqual([]);
});

test('T10 [B10] 完全断外网离线加载全部新增字体与 JetBrains Mono 斜体', async ({ page, context }) => {
  await context.route((url) => isHttpLike(url.toString()) && url.host !== LOCAL_HOST, (route) => route.abort('connectionrefused'));
  const allHttpHosts = [];
  const fontReqs = [];
  const fontResps = [];
  page.on('request', (req) => {
    if (isHttpLike(req.url())) allHttpHosts.push({ url: req.url(), host: hostOf(req.url()) });
    if (req.resourceType() === 'font' || /\.woff2(\?|$)/i.test(req.url())) fontReqs.push(req.url());
  });
  page.on('response', (resp) => {
    if (resp.request().resourceType() === 'font' || /\.woff2(\?|$)/i.test(resp.url())) {
      fontResps.push({
        url: resp.url(),
        status: resp.status(),
        contentType: (resp.headers()['content-type'] || '').split(';')[0].trim().toLowerCase(),
      });
    }
  });

  await openHome(page, { clearFont: true });

  const targets = [
    { desc: '400 16px "Inter"', needItalic: false, needBold: false },
    { desc: '700 16px "Inter"', needItalic: false, needBold: true },
    { desc: 'italic 400 16px "Inter"', needItalic: true, needBold: false },
    { desc: 'italic 700 16px "Inter"', needItalic: true, needBold: true },
    { desc: '400 16px "Atkinson Hyperlegible Next"', needItalic: false, needBold: false },
    { desc: '700 16px "Atkinson Hyperlegible Next"', needItalic: false, needBold: true },
    { desc: 'italic 400 16px "Atkinson Hyperlegible Next"', needItalic: true, needBold: false },
    { desc: 'italic 700 16px "Atkinson Hyperlegible Next"', needItalic: true, needBold: true },
    { desc: '400 16px "Google Sans Code"', needItalic: false, needBold: false },
    { desc: '700 16px "Google Sans Code"', needItalic: false, needBold: true },
    { desc: 'italic 400 16px "Google Sans Code"', needItalic: true, needBold: false },
    { desc: 'italic 700 16px "Google Sans Code"', needItalic: true, needBold: true },
    { desc: '400 16px "Google Sans Flex"', needItalic: false, needBold: false },
    { desc: '700 16px "Google Sans Flex"', needItalic: false, needBold: true },
    { desc: 'italic 400 16px "JetBrains Mono"', needItalic: true, needBold: false },
  ];

  for (const t of targets) {
    const res = await page.evaluate(async (desc) => {
      const faces = await document.fonts.load(desc);
      return {
        n: faces.length,
        statuses: faces.map((f) => f.status),
        weights: faces.map((f) => f.weight),
        styles: faces.map((f) => f.style),
      };
    }, t.desc);
    expect(res.n, `${t.desc} 应加载至少 1 个字面`).toBeGreaterThanOrEqual(1);
    expect(res.statuses.every((s) => s === 'loaded'), `${t.desc} 状态应全为 loaded：${JSON.stringify(res)}`).toBe(true);
    if (t.needItalic) {
      expect(res.styles.some((s) => s === 'italic'), `${t.desc} 应命中真实 italic 字面：${JSON.stringify(res)}`).toBe(true);
    }
    if (t.needBold) {
      expect(
        res.weights.some((w) => w === '700' || /\b700\b/.test(w) || /^\d+\s+([7-9]\d{2}|1000)$/.test(w)),
        `${t.desc} 应由真实 700 或覆盖 700 的可变字重提供：${JSON.stringify(res)}`,
      ).toBe(true);
    }
  }

  const foreignReqs = allHttpHosts.filter((x) => x.host !== LOCAL_HOST).map((x) => x.url);
  expect(foreignReqs, `全程零外网请求：${JSON.stringify(foreignReqs)}`).toEqual([]);
  expect(fontReqs.length, '应请求本机 woff2 字体文件').toBeGreaterThanOrEqual(5);
  expect(fontResps.length, '每个字体请求都应获得响应').toBe(fontReqs.length);
  for (const f of fontResps) {
    expect(hostOf(f.url), `字体必须来自本机同源：${f.url}`).toBe(LOCAL_HOST);
    expect(f.status, `${f.url} 应返回 HTTP 200`).toBe(200);
    expect(f.contentType, `${f.url} content-type 应包含 font/woff2`).toContain('font/woff2');
  }
});

test('T11 [B11] 开源合规与零专有资产残留（从同源 HTTP 响应检验 OFL 1.1 与零外链）', async ({ page }) => {
  const cssUrls = new Set();
  const jsUrls = new Set();
  page.on('response', (resp) => {
    const u = resp.url();
    if (!isHttpLike(u) || hostOf(u) !== LOCAL_HOST) return;
    const ct = (resp.headers()['content-type'] || '').toLowerCase();
    if (ct.includes('text/css') || /\.css(\?|$)/i.test(u)) cssUrls.add(u);
    if (ct.includes('javascript') || /\.m?js(\?|$)/i.test(u)) jsUrls.add(u);
  });

  await openHome(page, { clearFont: true });
  await page.waitForTimeout(800);

  const htmlResp = await fetch(`${BASE}/`);
  expect(htmlResp.status).toBe(200);
  const html = await htmlResp.text();
  for (const host of FORBIDDEN_FONT_HOSTS) {
    expect(html.includes(host), `HTML 不得含外网字体域名 ${host}`).toBe(false);
  }

  const fontAssetPaths = new Set();
  for (const cssUrl of cssUrls) {
    const resp = await fetch(cssUrl);
    expect(resp.status, `${cssUrl} 应可读取`).toBe(200);
    const css = await resp.text();
    for (const host of FORBIDDEN_FONT_HOSTS) {
      expect(css.includes(host), `CSS ${cssUrl} 不得含外网字体域名 ${host}`).toBe(false);
    }
    for (const m of css.matchAll(/url\(\s*["']?([^"')]+?\.woff2(?:\?[^"')]+)?)["']?\s*\)/gi)) {
      const resolved = new URL(m[1], cssUrl);
      expect(resolved.host, `字体地址必须同源：${m[1]}`).toBe(LOCAL_HOST);
      // 跳过打包在 /assets/ 下的第三方数学公式 KaTeX 字体
      if (/^\/assets\/KaTeX_[^/]+\.woff2$/i.test(resolved.pathname)) continue;
      fontAssetPaths.add(resolved.pathname);
    }
  }
  expect(fontAssetPaths.size, '同源 CSS 中应声明 /fonts/ 随包 woff2 字体资产').toBeGreaterThanOrEqual(4);

  for (const p of fontAssetPaths) {
    expect(p.startsWith('/fonts/'), `随包用户阅读字体应位于 /fonts/ 目录下：${p}`).toBe(true);
    const baseName = p.split('/').pop() || '';
    expect(PROPRIETARY_FONT_FILE_RE.test(baseName), `禁止随包分发专有/OS 字体文件：${p}`).toBe(false);
  }

  for (const jsUrl of jsUrls) {
    const resp = await fetch(jsUrl);
    expect(resp.status).toBe(200);
    const js = await resp.text();
    for (const host of FORBIDDEN_FONT_HOSTS) {
      expect(js.includes(host), `JS ${jsUrl} 不得含外网字体域名 ${host}`).toBe(false);
    }
  }

  // 校验全部 7 份随包字体家族许可证经同源 HTTP 返回 200 并包含 SIL OPEN FONT LICENSE Version 1.1 正文
  const expectedOflFiles = [
    '/fonts/OFL-dmsans.txt',
    '/fonts/OFL-newsreader.txt',
    '/fonts/OFL-jetbrainsmono.txt',
    '/fonts/OFL-googlesansflex.txt',
    '/fonts/OFL-googlesanscode.txt',
    '/fonts/OFL-inter.txt',
    '/fonts/OFL-atkinsonhyperlegiblenext.txt',
  ];
  for (const oflPath of expectedOflFiles) {
    const r = await fetch(`${BASE}${oflPath}`);
    expect(r.status, `${oflPath} 应经同源 HTTP 返回 200`).toBe(200);
    const text = await r.text();
    expect(
      /SIL\s+OPEN\s+FONT\s+LICENSE\s+Version\s+1\.1/i.test(text),
      `${oflPath} 应包含 SIL OPEN FONT LICENSE Version 1.1 正文`,
    ).toBe(true);
  }
});

test('T12 [B12] 跨入口同步与刷新首帧栈锁定', async ({ page }) => {
  await openHome(page, { clearFont: true });

  // 1) 设置中心外观页切换至 Atkinson Hyperlegible
  const modal = await openSettingsAppearance(page, '字体');
  await clickFontPreset(modal, /Atkinson Hyperlegible/i);
  await page.waitForTimeout(120);
  await closeSettingsModal(page);

  // 2) 顶栏外观弹层同步选中
  const pop = await openAppearancePopover(page, '字体');
  const popAtkinson = await getFontRowInfo(pop, /Atkinson Hyperlegible/i);
  const popDm = await getFontRowInfo(pop, /DM Sans/i);
  expect(isRowMarkedSelected(popAtkinson, popDm), `顶栏外观弹层应同步选中 Atkinson：${JSON.stringify({ popAtkinson, popDm })}`).toBe(true);
  await closeAppearancePopover(page);

  // 3) 移动端外观页同步选中（位于 complementary 侧抽屉内，先校验摘要再点入「界面与正文字体」子页校验选中行）
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const mobileMenu = page.getByRole('button', { name: '打开会话列表菜单' }).first();
  await expect(mobileMenu).toBeVisible({ timeout: 8_000 });
  await mobileMenu.click();
  await page.getByRole('button', { name: /外观|主题/ }).first().click();
  const mobileContainer = page.getByRole('complementary').first();
  await expect(mobileContainer, '移动端外观页应挂载在 complementary 侧抽屉').toBeVisible({ timeout: 8_000 });
  const mobileFontEntry = mobileContainer.getByRole('button', { name: /界面与正文字体/ }).first();
  await expect(mobileFontEntry, '移动端外观页应显示「界面与正文字体」入口').toBeVisible({ timeout: 8_000 });
  await expect(mobileFontEntry, '移动端外观页字体摘要应同步显示 Atkinson Hyperlegible').toContainText(/Atkinson Hyperlegible/i);
  await mobileFontEntry.click();
  const mobAtkinson = await getFontRowInfo(mobileContainer, /Atkinson Hyperlegible/i);
  const mobDm = await getFontRowInfo(mobileContainer, /DM Sans/i);
  expect(isRowMarkedSelected(mobAtkinson, mobDm), `移动端外观页应同步选中 Atkinson：${JSON.stringify({ mobAtkinson, mobDm })}`).toBe(true);

  // 4) 桌面端刷新并在 #root 首次出现子节点后的首帧/次帧连续采样，验证可见首帧即锁定生效计算栈，绝不先回落 DM Sans 再跳变
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    const samples = [];
    window.__r374FirstFrameSamples = samples;
    const capture = (phase) => {
      const root = document.documentElement;
      if (!root) return;
      const body = document.body;
      samples.push({
        phase,
        readingVar: getComputedStyle(root).getPropertyValue('--font-reading').trim(),
        uiVar: getComputedStyle(root).getPropertyValue('--font-ui').trim(),
        bodyFont: body ? getComputedStyle(body).fontFamily : '',
      });
    };
    let scheduled = false;
    const maybeScheduleFrames = () => {
      if (scheduled) return;
      const appRoot = document.getElementById('root');
      if (appRoot && appRoot.childElementCount > 0) {
        scheduled = true;
        capture('first-child');
        requestAnimationFrame(() => {
          capture('raf1');
          requestAnimationFrame(() => {
            capture('raf2');
            obs.disconnect();
          });
        });
      }
    };
    const obs = new MutationObserver(() => {
      maybeScheduleFrames();
    });
    obs.observe(document, { subtree: true, childList: true });
    document.addEventListener('DOMContentLoaded', () => {
      capture('domcontentloaded');
      maybeScheduleFrames();
    }, { once: true });
  });

  await page.reload({ waitUntil: 'load' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(150);

  const stableSample = await page.evaluate(() => ({
    phase: 'stable',
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    uiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
    bodyFont: getComputedStyle(document.body).fontFamily,
  }));
  const samples = await page.evaluate(() => window.__r374FirstFrameSamples || []);
  const effectiveSamples = [
    ...samples.filter((s) => ['first-child', 'raf1', 'raf2', 'domcontentloaded'].includes(s.phase)),
    stableSample,
  ];
  expect(samples.some((s) => s.phase === 'raf1'), '应捕获 #root 挂载后的首个 rAF 采样').toBe(true);
  expect(effectiveSamples.length, '应包含可见首帧、次帧、DOMContentLoaded 与稳定态采样').toBeGreaterThanOrEqual(4);
  for (const s of effectiveSamples) {
    expect(firstFontFamily(s.readingVar), `${s.phase} 首帧 --font-reading 应锁定 Atkinson：${s.readingVar}`).toMatch(/^atkinson hyperlegible/);
    expect(firstFontFamily(s.uiVar), `${s.phase} 首帧 --font-ui 应锁定 Atkinson：${s.uiVar}`).toMatch(/^atkinson hyperlegible/);
    if (s.bodyFont) {
      expect(firstFontFamily(s.bodyFont), `${s.phase} 首帧 body 计算字体栈应锁定 Atkinson：${s.bodyFont}`).toMatch(/^atkinson hyperlegible/);
    }
  }
});

test('T13 [B13] 明暗主题与皮肤启停共存（Google Sans Flex / Atkinson 不被清空）', async ({ page }) => {
  await openDemoSession(page, { clearFont: true });

  const assertCoexist = async (presetRe, expectedFirstRe, expectNoContextual) => {
    const pop = await openAppearancePopover(page, '字体');
    await clickFontPreset(pop, presetRe);
    await page.waitForTimeout(100);
    await closeAppearancePopover(page);

    const checkNow = async (stage) => {
      const state = await page.evaluate(() => ({
        stored: localStorage.getItem('cgui-reading-font'),
        readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
        uiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
        proseFont: getComputedStyle(document.querySelector('.markdown-content p')).fontFamily,
        proseLig: getComputedStyle(document.querySelector('.markdown-content p')).fontVariantLigatures,
        codeLig: getComputedStyle(document.querySelector('.markdown-content pre code')).fontVariantLigatures,
      }));
      expect(state.stored, `${stage}: localStorage 字体偏好不应被清空`).toBeTruthy();
      expect(expectedFirstRe.test(firstFontFamily(state.readingVar)), `${stage}: --font-reading 应保持生效：${state.readingVar}`).toBe(true);
      expect(expectedFirstRe.test(firstFontFamily(state.uiVar)), `${stage}: --font-ui 应保持生效：${state.uiVar}`).toBe(true);
      expect(expectedFirstRe.test(firstFontFamily(state.proseFont)), `${stage}: 正文应保持生效：${state.proseFont}`).toBe(true);
      if (expectNoContextual) {
        expect(state.proseLig, `${stage}: Google Sans Flex 非代码区应保持 no-contextual`).toBe('no-contextual');
        expect(state.codeLig, `${stage}: Google Sans Flex 代码区应保持 normal`).toBe('normal');
      }
    };

    for (const [mode, family] of [['深色', '默认'], ['浅色', '暖陶'], ['深色', 'Tokyo Night'], ['浅色', '默认']]) {
      await switchThemeInPopover(page, mode, family);
      await checkNow(`主题=${mode}/${family}`);
    }

    // 皮肤启用与停用
    const skinPop = await openAppearancePopover(page, '皮肤');
    const skinSection = page.locator('[data-cgui-skin-section]').first();
    await expect(skinSection, '皮肤页签应挂载 [data-cgui-skin-section]').toBeVisible({ timeout: 8_000 });
    const applyAny = skinSection.getByRole('button', { name: /试穿|应用/ }).first();
    if (!(await applyAny.isVisible())) {
      const devToggle = skinSection.locator('input[type="checkbox"]').first();
      if (await devToggle.isVisible() && !(await devToggle.isChecked())) {
        await devToggle.click({ force: true });
        const confirm = page.getByRole('dialog').getByRole('button', { name: '我明白,启用', exact: true });
        await expect.poll(async () => {
          if (await confirm.isVisible()) return 'confirm';
          if (await devToggle.isChecked()) return 'checked';
          return 'wait';
        }, { timeout: 10_000 }).not.toBe('wait');
        if (await confirm.isVisible()) {
          await confirm.click();
          await page.waitForTimeout(120);
        }
        await openAppearancePopover(page, '皮肤');
      }
      await skinSection.getByRole('button', { name: /导入|生成/ }).first().click();
      const dialog = page.locator('[data-cgui-skin-dialog]');
      await expect(dialog).toBeVisible({ timeout: 8_000 });
      await dialog.locator('input[type="file"][accept*=".cguiskin"]').first().setInputFiles({
        name: 'r374-coexist.cguiskin',
        mimeType: 'application/zip',
        buffer: makeMinimalSkinZip('R374共存皮肤'),
      });
      await expect(dialog).toContainText('已导入', { timeout: 10_000 });
      await dialog.locator('button').first().click();
      await openAppearancePopover(page, '皮肤');
    }
    void skinPop;
    await skinSection.getByRole('button', { name: /试穿|应用/ }).first().click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), {
      timeout: 8_000,
      message: '应用皮肤后 html 应挂上 data-cgui-skin',
    }).not.toBeNull();
    await closeAppearancePopover(page);
    await checkNow('启用皮肤后');

    await openAppearancePopover(page, '皮肤');
    const offBtn = skinSection.getByRole('button', { name: /停用|取消应用|恢复默认|退出试穿|还原|不使用/ }).first();
    await expect(offBtn, '启用皮肤后应提供停用入口').toBeVisible({ timeout: 8_000 });
    await offBtn.click();
    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-cgui-skin')), {
      timeout: 8_000,
      message: '停用皮肤后 html 不应残留 data-cgui-skin',
    }).toBeNull();
    await closeAppearancePopover(page);
    await checkNow('停用皮肤后');
  };

  await assertCoexist(/Google Sans Flex/i, /^google sans flex$/i, true);
  await assertCoexist(/Atkinson Hyperlegible/i, /^atkinson hyperlegible/i, false);
});

test('T14 [B14] 恶意注入拦截与受限存储兜底', async ({ page }) => {
  const maliciousPayloads = [
    'bad\\font',
    'foo(bar)',
    '<script>alert(1)</script>',
    'x) URL(https://evil.example/f.woff2',
    'uRl(data:font/woff2;base64,AAAA)',
    'foo";background:red;"',
    "foo'bar",
    'Arial; } body { display: none',
    'Inter/*comment*/',
    'Inter\nEvil',
    'Inter\u0000Evil',
    `  ${'A'.repeat(520)}  `,
    'B'.repeat(129),
  ];

  await openHome(page, { clearFont: true });
  for (const payload of maliciousPayloads) {
    await page.evaluate((val) => localStorage.setItem('cgui-reading-font', val), payload);
    await page.reload({ waitUntil: 'load' });
    await expect(page.locator('[data-cgui="topbar"], [data-cgui="home-input"]').first()).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(150);
    const state = await page.evaluate(() => ({
      readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
      uiVar: getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim(),
      bodyFont: getComputedStyle(document.body).fontFamily,
      rootStyle: document.documentElement.getAttribute('style') || '',
      styleTexts: [...document.querySelectorAll('style')].map((s) => s.textContent || '').join('\n'),
    }));
    expect(firstFontFamily(state.readingVar), `非法值 ${JSON.stringify(payload.slice(0, 40))} 应回退 DM Sans：${state.readingVar}`).toBe('dm sans');
    expect(firstFontFamily(state.uiVar), `非法值 ${JSON.stringify(payload.slice(0, 40))} 应回退 DM Sans：${state.uiVar}`).toBe('dm sans');
    expect(firstFontFamily(state.bodyFont), `非法值 ${JSON.stringify(payload.slice(0, 40))} body 应回退 DM Sans：${state.bodyFont}`).toBe('dm sans');
    for (const frag of ['evil.example', 'display: none', 'background:red', '<script>alert(1)</script>', '/*comment*/']) {
      expect(state.rootStyle.includes(frag), `root style 不得拼入注入片段 ${frag}`).toBe(false);
      expect(state.styleTexts.includes(frag), `<style> 不得拼入注入片段 ${frag}`).toBe(false);
    }
  }

  // 模拟 localStorage 读写抛出 SecurityError
  const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 900 } });
  const blockedPage = await ctx.newPage();
  const blockedErrors = [];
  blockedPage.on('pageerror', (err) => blockedErrors.push(String((err && err.message) || err)));
  await blockedPage.addInitScript(() => {
    Storage.prototype.getItem = function () {
      throw new DOMException('storage read blocked', 'SecurityError');
    };
    Storage.prototype.setItem = function () {
      throw new DOMException('storage write blocked', 'SecurityError');
    };
  });
  await openHome(blockedPage, { skipSeedStorage: true });
  const fallbackState = await blockedPage.evaluate(() => ({
    bodyTextLen: (document.body.innerText || '').trim().length,
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    bodyFont: getComputedStyle(document.body).fontFamily,
  }));
  expect(fallbackState.bodyTextLen, '存储抛 SecurityError 时首屏应正常渲染文本').toBeGreaterThan(10);
  expect(firstFontFamily(fallbackState.readingVar), '存储抛 SecurityError 时默认 --font-reading 应为 DM Sans').toBe('dm sans');
  expect(firstFontFamily(fallbackState.bodyFont), '存储抛 SecurityError 时默认 body 字体应为 DM Sans').toBe('dm sans');
  expect(blockedErrors, '存储抛 SecurityError 时不得产生未捕获 pageerror').toEqual([]);
  await ctx.close();
});
