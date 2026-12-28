// r323-ui-typography-surface-polish 黑盒验收测试（T01–T22）
// 依据：.devflow/r323-ui-typography-surface-polish-接口.md
// 原则：仅通过页面可见元素、角色/文案、公共属性、getComputedStyle、document.fonts.load、
//       网络请求与真实交互（悬停/滚动/选区）观测行为；不导入源码、不 mock 内部层。
import { test as base, expect, webkit } from '@playwright/test';

const BASE = process.env.R323_BASE_URL || 'http://127.0.0.1:6711';
const LOCAL_HOST = new URL(BASE).host;
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const READING_FONT_KEY = 'cgui-reading-font';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获异常 (pageerror)').toEqual([]);
  },
});

// ───────── 独立颜色与对比度工具（纯 sRGB / WCAG 2.1 计算）─────────
function parseRgba(str) {
  if (!str || typeof str !== 'string') return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = str.match(/color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i);
  if (s) return { r: Number(s[1]) * 255, g: Number(s[2]) * 255, b: Number(s[3]) * 255, a: s[4] === undefined ? 1 : Number(s[4]) };
  return { r: 0, g: 0, b: 0, a: 0 };
}

function compositeOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

function relLum(c) {
  const ch = (v) => {
    const x = Math.max(0, Math.min(1, v / 255));
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbDist(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b) + Math.abs(a.a - b.a) * 255;
}

function firstFontFamily(stack) {
  return String(stack || '')
    .split(',')[0]
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
}

function toHex({ r, g, b }) {
  const h = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

// ───────── 页面公共准备与交互助手 ─────────
async function stubUpdateEndpoints(page) {
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
}

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(120);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openHome(page, { initStorage = null, skipCleanFont = false } = {}) {
  await stubUpdateEndpoints(page);
  await page.addInitScript(({ init, clearFont }) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (clearFont) localStorage.removeItem('cgui-reading-font');
      if (init) {
        for (const [k, v] of Object.entries(init)) {
          if (v === null) localStorage.removeItem(k);
          else localStorage.setItem(k, String(v));
        }
      }
    } catch { /* 容忍存储受限场景 */ }
  }, { init: initStorage, clearFont: !skipCleanFont && !(initStorage && Object.prototype.hasOwnProperty.call(initStorage, READING_FONT_KEY)) });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);
}

async function openDemoSession(page, opts = {}) {
  await openHome(page, opts);
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 15_000 });
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessBtn = page.locator('aside').getByRole('button', { name: /R323/ }).first();
  await expect(sessBtn, '侧栏应出现 R323 演示会话').toBeVisible({ timeout: 15_000 });
  await sessBtn.click();
  await expect(page.locator('.markdown-content').first(), '会话助手正文应可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

async function openThemePopover(page, tabName) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '主题弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  if (tabName) {
    await pop.getByRole('tab', { name: tabName, exact: true }).click();
    await page.waitForTimeout(120);
  }
  return pop;
}

async function closeThemePopover(page) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (await pop.isVisible().catch(() => false)) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await page.waitForTimeout(100);
  }
}

async function switchTheme(page, modeLabel, familyLabel) {
  const pop = await openThemePopover(page, '配色');
  if (modeLabel) {
    await pop.getByRole('button', { name: modeLabel, exact: true }).click();
    await page.waitForTimeout(60);
  }
  if (familyLabel) {
    await pop.getByRole('button', { name: familyLabel, exact: true }).click();
    await page.waitForTimeout(80);
  }
  await closeThemePopover(page);
}

async function normalizeColorInPage(page, colorExpr) {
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

// ───────────────────────── 一、字体加载、默认阅读字体与字重渲染 ─────────────────────────

test('T01 [B-FONT-1] 未自定义字体时界面与正文默认以 DM Sans 为首项并含中文无衬线回退，选择器默认选中无衬线', async ({ page }) => {
  await openDemoSession(page);
  const fonts = await page.evaluate(() => ({
    bodyFont: getComputedStyle(document.body).fontFamily,
    mdFont: getComputedStyle(document.querySelector('.markdown-content')).fontFamily,
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    stored: localStorage.getItem('cgui-reading-font'),
  }));
  expect(firstFontFamily(fonts.bodyFont), `body 字体栈首项应为 DM Sans，实际：${fonts.bodyFont}`).toBe('dm sans');
  expect(fonts.bodyFont, `body 字体栈应包含 Microsoft YaHei UI，实际：${fonts.bodyFont}`).toContain('Microsoft YaHei UI');
  expect(firstFontFamily(fonts.mdFont), `对话正文首项应为 DM Sans，实际：${fonts.mdFont}`).toBe('dm sans');
  expect(fonts.mdFont, `对话正文应包含 PingFang SC，实际：${fonts.mdFont}`).toContain('PingFang SC');
  expect(fonts.mdFont, `对话正文应包含 Microsoft YaHei UI，实际：${fonts.mdFont}`).toContain('Microsoft YaHei UI');
  expect(firstFontFamily(fonts.readingVar), `--font-reading 首项应为 DM Sans，实际：${fonts.readingVar}`).toBe('dm sans');
  expect(fonts.stored, '首次未设置时不应主动写入默认字体到 localStorage').toBeNull();

  // 检查「字体」页签中无衬线 (DM Sans) 标示为默认且处于选中态，衬线 (Newsreader) 不再标示为默认
  const pop = await openThemePopover(page, '字体');
  const selectionInfo = await pop.evaluate((el) => {
    const patterns = [/DM Sans/i, /Newsreader/i, /JetBrains Mono/i];
    const rowOf = (re) => {
      const others = patterns.filter((p) => p.source !== re.source);
      const isMatch = (n) => {
        const txt = (n.textContent || '').trim();
        const rect = n.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.height < 64
          && re.test(txt)
          && !others.some((o) => o.test(txt));
      };
      const node = [...el.querySelectorAll('button, [role="option"], [role="radio"], li, label')].find(isMatch)
        || [...el.querySelectorAll('div')].find(isMatch);
      if (!node) return null;
      const cs = getComputedStyle(node);
      const labelText = [node.textContent, node.getAttribute('aria-label'), node.getAttribute('title')]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
      return {
        text: labelText,
        ariaPressed: node.getAttribute('aria-pressed'),
        ariaChecked: node.getAttribute('aria-checked'),
        ariaSelected: node.getAttribute('aria-selected'),
        dataSelected: node.getAttribute('data-selected') || node.getAttribute('data-active'),
        bg: cs.backgroundColor,
        fontWeight: cs.fontWeight,
        hasSvg: node.querySelectorAll('svg').length,
      };
    };
    return { sans: rowOf(/DM Sans/i), serif: rowOf(/Newsreader/i) };
  });
  expect(selectionInfo.sans, '字体选择器应显示包含 DM Sans 的无衬线选项').not.toBeNull();
  expect(selectionInfo.serif, '字体选择器应显示包含 Newsreader 的衬线选项').not.toBeNull();
  expect(selectionInfo.sans.text, `无衬线选项文案/标签应标示为默认，实际：${selectionInfo.sans.text}`).toMatch(/默认/);
  expect(selectionInfo.serif.text, `衬线选项文案/标签不应标示为默认，实际：${selectionInfo.serif.text}`).not.toMatch(/默认/);
  const sansMarked = selectionInfo.sans.ariaPressed === 'true'
    || selectionInfo.sans.ariaChecked === 'true'
    || selectionInfo.sans.ariaSelected === 'true'
    || selectionInfo.sans.dataSelected === 'true'
    || selectionInfo.sans.hasSvg > (selectionInfo.serif?.hasSvg ?? 0)
    || selectionInfo.sans.bg !== selectionInfo.serif?.bg
    || Number(selectionInfo.sans.fontWeight) > Number(selectionInfo.serif?.fontWeight || 400);
  expect(sansMarked, `无衬线 (DM Sans) 选项应处于选中态，实测：${JSON.stringify(selectionInfo)}`).toBe(true);
});

test('T02 [B-FONT-2] 已保存衬线预设或有效系统字体的老用户选择保留不重置，衬线含完整中文回退栈', async ({ page }) => {
  // 1) 衬线预设
  await openDemoSession(page, { initStorage: { [READING_FONT_KEY]: 'newsreader' } });
  const serifState = await page.evaluate(() => ({
    stored: localStorage.getItem('cgui-reading-font'),
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    mdFont: getComputedStyle(document.querySelector('.markdown-content')).fontFamily,
  }));
  expect(serifState.stored, '衬线预设应保留在 localStorage 不被重置').toBe('newsreader');
  const expectedOrder = ['newsreader', 'songti sc', 'source han serif sc', 'stsong', 'georgia', 'serif'];
  const families = serifState.readingVar
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter(Boolean);
  let cursor = -1;
  for (const name of expectedOrder) {
    const idx = families.indexOf(name);
    expect(idx, `--font-reading 应包含「${name}」，实际：${serifState.readingVar}`).toBeGreaterThan(-1);
    expect(idx, `「${name}」顺序应位于前一项之后，实际：${serifState.readingVar}`).toBeGreaterThan(cursor);
    cursor = idx;
  }
  expect(serifState.mdFont.toLowerCase(), `对话正文计算字体栈应包含 Songti SC，实际：${serifState.mdFont}`).toContain('songti sc');

  // 2) 有效系统字体
  await openDemoSession(page, { initStorage: { [READING_FONT_KEY]: 'PingFang SC' } });
  const sysState = await page.evaluate(() => ({
    stored: localStorage.getItem('cgui-reading-font'),
    readingVar: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
    mdFont: getComputedStyle(document.querySelector('.markdown-content')).fontFamily,
  }));
  expect(sysState.stored, '有效系统字体名应保留不重置').toBe('PingFang SC');
  expect(sysState.readingVar, `--font-reading 应生效 PingFang SC，实际：${sysState.readingVar}`).toContain('PingFang SC');
  expect(sysState.mdFont, `对话正文应包含 PingFang SC，实际：${sysState.mdFont}`).toContain('PingFang SC');
});

test('T03 [B-FONT-3] 断外网时正体 700 可变字重与斜体 400 全部 loaded、本机 200 font/woff2 且等宽斜体可见', async ({ page, context }) => {
  await context.route((url) => url.host !== LOCAL_HOST, (route) => route.abort('connectionrefused'));
  const fontReqs = [];
  const fontResps = [];
  page.on('request', (r) => {
    if (r.resourceType() === 'font' || /\.woff2(\?|$)/i.test(r.url())) fontReqs.push(r.url());
  });
  page.on('response', (resp) => {
    if (resp.request().resourceType() === 'font' || /\.woff2(\?|$)/i.test(resp.url())) {
      fontResps.push({ url: resp.url(), status: resp.status(), type: resp.headers()['content-type'] || '' });
    }
  });

  await openDemoSession(page);
  const descs = [
    '700 16px "DM Sans"',
    '600 16px "DM Sans"',
    'italic 400 16px "DM Sans"',
    '700 16px "JetBrains Mono"',
    '500 16px "JetBrains Mono"',
    'italic 400 16px "JetBrains Mono"',
    '700 16px "Newsreader"',
    '300 16px "Newsreader"',
    'italic 400 16px "Newsreader"',
  ];
  for (const d of descs) {
    const res = await page.evaluate(async (desc) => {
      const faces = await document.fonts.load(desc);
      return {
        n: faces.length,
        statuses: faces.map((f) => f.status),
        weights: faces.map((f) => f.weight),
        styles: faces.map((f) => f.style),
      };
    }, d);
    expect(res.n, `${d} 应至少加载 1 个字体面`).toBeGreaterThanOrEqual(1);
    expect(res.statuses.every((s) => s === 'loaded'), `${d} 状态应全为 loaded，实际：${JSON.stringify(res)}`).toBe(true);
    if (d.startsWith('700 ')) {
      expect(res.weights.some((w) => w === '700' || /\b700\b/.test(w) || /^\d+\s+([7-9]\d{2}|1000)$/.test(w)), `${d} 应由真实 700 或覆盖 700 的可变字重提供，实际 weight：${JSON.stringify(res.weights)}`).toBe(true);
    }
    if (d.startsWith('italic 400 ') && !/jetbrains mono/i.test(d)) {
      expect(res.styles.some((s) => s === 'italic'), `${d} 应为真实 italic 字面，实际 style：${JSON.stringify(res.styles)}`).toBe(true);
    }
  }

  expect(fontReqs.length, '应请求本机字体文件').toBeGreaterThanOrEqual(1);
  const foreign = fontReqs.filter((u) => new URL(u).host !== LOCAL_HOST);
  expect(foreign, '禁止向非本机主机请求字体').toEqual([]);
  for (const f of fontResps) {
    expect(f.status, `${f.url} 应返回 200`).toBe(200);
    expect(f.type.split(';')[0].trim().toLowerCase(), `${f.url} MIME 应为 font/woff2`).toBe('font/woff2');
  }

  // 等宽斜体内容渲染可见、宽高 > 0 且字体为等宽（不要求等宽存在独立 italic woff2 字面）
  const italicMonoEl = page.locator('em code, code em').filter({ hasText: 'italic_mono_sample' }).first();
  const italicMonoBox = await italicMonoEl.boundingBox();
  expect(italicMonoBox && italicMonoBox.width > 0 && italicMonoBox.height > 0, '等宽斜体文本应正常显示不消失').toBe(true);
  const italicMonoFont = await italicMonoEl.evaluate((el) => getComputedStyle(el).fontFamily);
  expect(italicMonoFont.toLowerCase(), `等宽斜体文本应保持等宽字体，实际：${italicMonoFont}`).toMatch(/jetbrains mono|monospace/);
});

test('T04 [B-FONT-4] 首页预加载本机拉丁无衬线 woff2（带 crossorigin），无衬线大字体预加载且单次命中无未使用警告', async ({ page }) => {
  const res = await fetch(`${BASE}/`);
  expect(res.status).toBe(200);
  const html = await res.text();
  for (const h of FONT_HOSTS) {
    expect(html.includes(h), `首页 HTML 不得出现外网字体主机 ${h}`).toBe(false);
  }

  const preloadWarnings = [];
  const reqUrls = [];
  page.on('console', (msg) => {
    if (msg.type() === 'warning' || msg.type() === 'error') {
      const text = msg.text();
      if (/preload/i.test(text) && /not used/i.test(text)) preloadWarnings.push(text);
    }
  });
  page.on('request', (r) => reqUrls.push(r.url()));

  await openHome(page);
  await page.waitForTimeout(3500);

  const fontPreloads = await page.evaluate(() => [...document.querySelectorAll('head link[rel="preload"][as="font"]')].map((l) => ({
    href: l.getAttribute('href') || '',
    crossorigin: l.getAttribute('crossorigin'),
    type: l.getAttribute('type') || '',
  })));
  expect(fontPreloads.length, '首页 <head> 应声明本机无衬线字体 preload').toBeGreaterThanOrEqual(1);
  for (const p of fontPreloads) {
    expect(/^https?:/i.test(p.href), `预加载地址应为本机相对路径，实际：${p.href}`).toBe(false);
    expect(p.crossorigin, `字体预加载应携带 crossorigin 属性，实际：${JSON.stringify(p)}`).not.toBeNull();
    expect(/newsreader/i.test(p.href), `首屏不应无端预加载衬线大字体 Newsreader，实际：${p.href}`).toBe(false);
  }
  const hasLatinSansPreload = fontPreloads.some((p) => /dm[-_]?sans/i.test(p.href) && /\.woff2(\?|$)/i.test(p.href));
  expect(hasLatinSansPreload, `预加载应指向 DM Sans woff2，实际：${JSON.stringify(fontPreloads)}`).toBe(true);

  const targetHref = fontPreloads.find((p) => /dm[-_]?sans/i.test(p.href)).href;
  const hitCount = reqUrls.filter((u) => new URL(u).pathname === new URL(targetHref, BASE).pathname).length;
  expect(hitCount, `首屏对 ${targetHref} 应合并为单次网络请求，实际请求次数：${hitCount}`).toBe(1);
  expect(preloadWarnings, `控制台不应有预加载未使用警告，实际：${JSON.stringify(preloadWarnings)}`).toEqual([]);
});

test('T05 [B-FONT-5] 抗锯齿 -webkit-font-smoothing 在 2dppx 为 antialiased，1dppx 不强制 antialiased', async ({ browser }) => {
  const readSmoothing = async (dpr) => {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, deviceScaleFactor: dpr });
    try {
      const p = await ctx.newPage();
      await openHome(p);
      return await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('-webkit-font-smoothing').trim());
    } finally {
      await ctx.close();
    }
  };
  const s2 = await readSmoothing(2);
  const s1 = await readSmoothing(1);
  expect(s2, '2dppx 下 -webkit-font-smoothing 应为 antialiased').toBe('antialiased');
  expect(s1, `1dppx 下不应强制应用 antialiased，实际：${s1}`).not.toBe('antialiased');
});

test('T06 [B-FONT-6] 字体选择器切换后正文与内嵌生成式界面同步跟随，代码块与行内代码保持等宽', async ({ page }) => {
  await openDemoSession(page);
  const check = async (name, matcher, expectedFirst) => {
    const pop = await openThemePopover(page, '字体');
    const btn = pop.getByRole('button', { name: matcher }).first();
    const target = (await btn.count()) > 0 ? btn : pop.getByText(matcher).first();
    await target.click();
    await page.waitForTimeout(150);
    await closeThemePopover(page);

    const state = await page.evaluate(() => {
      const md = document.querySelector('.markdown-content');
      const code = document.querySelector('pre code');
      const inline = document.querySelector('.markdown-content p code');
      const genui = [...document.querySelectorAll('*')].find((e) => e.childNodes.length && [...e.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.includes('R323_GENUI_BODY_TEXT')));
      return {
        mdFont: md ? getComputedStyle(md).fontFamily : '',
        codeFont: code ? getComputedStyle(code).fontFamily : '',
        inlineFont: inline ? getComputedStyle(inline).fontFamily : '',
        genuiFont: genui ? getComputedStyle(genui).fontFamily : null,
      };
    });
    expect(firstFontFamily(state.mdFont), `切换到「${name}」后正文首项应为 ${expectedFirst}，实际：${state.mdFont}`).toBe(expectedFirst);
    expect(state.codeFont.toLowerCase(), `代码块应保持等宽字体，实际：${state.codeFont}`).toMatch(/jetbrains mono|monospace/);
    expect(state.inlineFont.toLowerCase(), `行内代码应保持等宽字体，实际：${state.inlineFont}`).toMatch(/jetbrains mono|monospace/);
    if (state.genuiFont !== null) {
      expect(firstFontFamily(state.genuiFont), `内嵌生成式界面正文应跟随切换为 ${expectedFirst}，实际：${state.genuiFont}`).toBe(expectedFirst);
    }
  };
  await check('衬线 (Newsreader)', /Newsreader/i, 'newsreader');
  await check('等宽 (JetBrains Mono)', /JetBrains Mono/i, 'jetbrains mono');
  await check('无衬线 (DM Sans)', /DM Sans/i, 'dm sans');
});

// ───────────────────────── 二、边框清晰度、背景光斑与默认浅色明度台阶 ─────────────────────────

test('T07 [B-SURF-1] 非玻璃主题主要边框为整数 1px（无 0.5px 与双倍 2px），经典玻璃保持 0.5px 与磨砂', async ({ browser, browserName }) => {
  // Chromium 的 getComputedStyle 会把 0.5px snap 到 1px（zoom 1.2 下为 0.833333px），
  // 只有 WebKit 在 deviceScaleFactor=2 下能真实报告 0.5px 与 1px 差异，故本条统一走 WebKit @2x 观测。
  const ownsBrowser = browserName !== 'webkit';
  const wkBrowser = ownsBrowser ? await webkit.launch({ headless: true }) : browser;
  const ctx = await wkBrowser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  try {
    const page = await ctx.newPage();
    await openDemoSession(page);
    const measureBorders = () => page.evaluate(() => {
      const pick = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const cs = getComputedStyle(el);
        return {
          top: cs.borderTopWidth,
          right: cs.borderRightWidth,
          bottom: cs.borderBottomWidth,
          left: cs.borderLeftWidth,
          backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        };
      };
      const glassEls = [...document.querySelectorAll('[class*="glass-"]')].filter((e) => e.getBoundingClientRect().width > 40).slice(0, 8).map((e) => {
        const cs = getComputedStyle(e);
        return {
          cls: String(e.className).slice(0, 32),
          sides: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth],
          backdrop: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
        };
      });
      return {
        topbar: pick('[data-cgui="topbar"]'),
        sidebar: pick('[data-cgui="sidebar"]'),
        composer: pick('[data-cgui="composer"]') || pick('[data-cgui="home-input"]'),
        glassEls,
      };
    });

    // 非玻璃主题：默认浅色、默认深色、青瓷静石浅色
    for (const [mode, fam] of [['浅色', '默认'], ['深色', '默认'], ['浅色', '青瓷静石']]) {
      await switchTheme(page, mode, fam);
      const b = await measureBorders();
      const visibleWidths = [];
      for (const [name, obj] of [['topbar', b.topbar], ['sidebar', b.sidebar], ['composer', b.composer]]) {
        if (!obj) continue;
        for (const w of [obj.top, obj.right, obj.bottom, obj.left]) {
          const num = parseFloat(w);
          if (num > 0) visibleWidths.push({ where: name, w, num });
        }
      }
      for (const g of b.glassEls) {
        for (const w of g.sides) {
          const num = parseFloat(w);
          if (num > 0) visibleWidths.push({ where: g.cls, w, num });
        }
      }
      expect(visibleWidths.length, `${mode}/${fam} 应采到可见边框样本`).toBeGreaterThan(0);
      const subpixel = visibleWidths.filter((x) => Math.abs(x.num - 1) > 0.05);
      expect(subpixel, `${mode}/${fam} 非玻璃主题可见边框应均为 1px（无 0.5px 次像素或 2px 双线），异常：${JSON.stringify(subpixel)}`).toEqual([]);
    }

    // 经典玻璃主题（浅色与深色）：保持 0.5px 边框
    for (const mode of ['浅色', '深色']) {
      await switchTheme(page, mode, '玻璃拟态(经典)');
      const b = await measureBorders();
      const allWidths = [
        ...(b.topbar ? [b.topbar.bottom] : []),
        ...b.glassEls.flatMap((g) => g.sides),
      ].map((w) => parseFloat(w)).filter((n) => n > 0);
      expect(allWidths.some((n) => n > 0 && n <= 0.6), `经典玻璃 ${mode} 应保持 0.5px 细边框，实测：${JSON.stringify(allWidths)}`).toBe(true);
    }
  } finally {
    await ctx.close();
    if (ownsBrowser) await wkBrowser.close();
  }
});

test('T08 [B-SURF-2] 默认浅色与默认深色主题 body 的 background-image 为 none（无暖色光斑）', async ({ page }) => {
  await openHome(page);
  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '默认');
    const bgImg = await page.evaluate(() => getComputedStyle(document.body).backgroundImage);
    expect(bgImg, `默认${mode}主题 body background-image 应为 none，实际：${bgImg}`).toBe('none');
  }
});

test('T09 [B-SURF-3] 暖陶与晴空主题保留专属背景，自定义皮肤背景正常覆盖生效', async ({ page }) => {
  await openHome(page);
  for (const mode of ['浅色', '深色']) {
    await switchTheme(page, mode, '暖陶');
    const warmImg = await page.evaluate(() => getComputedStyle(document.body).backgroundImage);
    expect(warmImg, `暖陶 ${mode} 应保留径向光斑背景`).toContain('radial-gradient');

    await switchTheme(page, mode, '晴空');
    const skyImg = await page.evaluate(() => getComputedStyle(document.body).backgroundImage);
    expect(skyImg, `晴空 ${mode} 应保留竖向天空渐变背景`).toContain('linear-gradient');
  }

  // 导入最小自定义皮肤并启用（先开「开发者皮肤」若需启用，或仅验证 skin.json T1 覆盖）
  await switchTheme(page, '浅色', '默认');
  const pop = await openThemePopover(page, '皮肤');
  await pop.getByRole('button', { name: /导入|生成/ }).first().click();
  const dialog = page.locator('[data-cgui-skin-dialog]');
  await expect(dialog).toBeVisible({ timeout: 8_000 });
  await dialog.getByRole('button', { name: /配置|JSON|粘贴皮肤/ }).first().click();
  await dialog.locator('input[maxlength="40"]').fill('R323测试皮肤');
  const skinJson = JSON.stringify({
    format: 'cgui-skin/1',
    name: 'R323测试皮肤',
    light: { vars: { '--color-accent': '#2563EB', '--color-canvas': '#F2F7FF' } },
    dark: { vars: { '--color-accent': '#60A5FA', '--color-canvas': '#0F172A' } },
  }, null, 2);
  await dialog.locator('textarea').first().fill(skinJson);
  await dialog.getByRole('button', { name: '保存为皮肤' }).click();
  await expect(dialog).toContainText('已导入', { timeout: 10_000 });
  await dialog.locator('button').first().click();

  const skinSection = page.locator('[data-cgui-skin-section]');
  await expect(skinSection.getByText('R323测试皮肤').first()).toBeVisible({ timeout: 8_000 });
  const applyBtn = skinSection.getByRole('button', { name: '应用', exact: true }).first();
  await expect(applyBtn, '自定义皮肤卡片应提供「应用」按钮').toBeVisible({ timeout: 8_000 });
  await applyBtn.click();
  await page.waitForTimeout(200);
  const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim().toUpperCase());
  expect(accent, '激活自定义皮肤后 --color-accent 应被皮肤覆盖').toBe('#2563EB');
});

test('T10 [B-SURF-4] 默认浅色呈现 #F3F3F6 / #FAFAFB / #FFFFFF 三层台阶与色卡预览，可达主题折叠行对比度合格', async ({ page }) => {
  await openDemoSession(page);
  await switchTheme(page, '浅色', '默认');
  const layers = await page.evaluate(() => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const sidebar = document.querySelector('[data-cgui="sidebar"]');
    return {
      bodyBg: norm(getComputedStyle(document.body).backgroundColor),
      sidebarBg: sidebar ? norm(getComputedStyle(sidebar).backgroundColor) : '',
      canvasVar: norm(getComputedStyle(document.documentElement).getPropertyValue('--color-canvas').trim()),
    };
  });
  expect(toHex(parseRgba(layers.canvasVar)), `默认浅色主画布应为 #FAFAFB，实测：${layers.canvasVar}`).toBe('#FAFAFB');
  expect(toHex(parseRgba(layers.bodyBg)), `默认浅色 body 背景应为 #FAFAFB，实测：${layers.bodyBg}`).toBe('#FAFAFB');
  expect(toHex(parseRgba(layers.sidebarBg)), `默认浅色侧栏底色应为 #F3F3F6，实测：${layers.sidebarBg}`).toBe('#F3F3F6');

  // 检查主题弹层底色（抬升面 #FFFFFF）及「默认」色卡预览画布色 (#FAFAFB)
  const pop = await openThemePopover(page, '配色');
  const popInfo = await pop.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const defBtn = [...el.querySelectorAll('button')].find((b) => b.textContent.trim() === '默认');
    const swatchDivs = defBtn ? [defBtn, ...defBtn.querySelectorAll('div')].map((d) => norm(getComputedStyle(d).backgroundColor)) : [];
    return {
      popBg: norm(getComputedStyle(el).backgroundColor),
      swatchDivs,
    };
  });
  expect(toHex(parseRgba(popInfo.popBg)), `默认浅色主题弹层抬升底色应为 #FFFFFF，实测：${popInfo.popBg}`).toBe('#FFFFFF');
  expect(popInfo.swatchDivs.some((c) => toHex(parseRgba(c)) === '#FAFAFB'), `默认浅色预览色卡应包含 #FAFAFB，实测：${JSON.stringify(popInfo.swatchDivs.map((c) => toHex(parseRgba(c))))}`).toBe(true);

  // 遍历全部可见 15 个主题家族 × 浅/深（30 套可达主题）检查侧栏主要文案与画布文字对比度 >= 4.5
  const families = ['默认', '青瓷静石', '靛青工坊', '松烟苔绿', '绯砂赤墨', '琥珀黑金', '雾梅烟紫', '冰川钴蓝', '钛灰无彩', '焙铜暖啡', '玻璃拟态(经典)', '暖陶', '炭橘', '青碧', '晴空'];
  const bad = [];
  for (const mode of ['浅色', '深色']) {
    await pop.getByRole('button', { name: mode, exact: true }).click();
    for (const fam of families) {
      await pop.getByRole('button', { name: fam, exact: true }).click();
      await page.waitForTimeout(30);
      const sample = await page.evaluate(() => {
        const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
        const ctx = cvs.getContext('2d', { willReadFrequently: true });
        const norm = (c) => {
          ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
        };
        const p = document.querySelector('.markdown-content p');
        return {
          bodyBg: norm(getComputedStyle(document.body).backgroundColor),
          textFg: p ? norm(getComputedStyle(p).color) : norm(getComputedStyle(document.body).color),
        };
      });
      const r = contrastRatio(parseRgba(sample.textFg), parseRgba(sample.bodyBg));
      if (r < 4.5) bad.push(`${mode}/${fam}: ${r.toFixed(2)}`);
    }
  }
  expect(bad, `主题正文对比度应均 ≥ 4.5:1，不达标：${JSON.stringify(bad)}`).toEqual([]);
});

// ───────────────────────── 三、深浅主题一致性与语义状态色 ─────────────────────────

test('T11 [B-THEME-1] 6 组「系统明暗 × App 主题」矩阵下滚动条、选区、胶囊与禁用态严格跟随 App 明暗不串色', async ({ browser }) => {
  const cases = [
    { name: '系统深+显式浅默认', sys: 'dark', mode: '浅色', fam: '默认', expectDark: false },
    { name: '系统浅+显式深默认', sys: 'light', mode: '深色', fam: '默认', expectDark: true },
    { name: '系统深+跟随系统', sys: 'dark', mode: '跟随系统', fam: '默认', expectDark: true },
    { name: '系统浅+跟随系统', sys: 'light', mode: '跟随系统', fam: '默认', expectDark: false },
    { name: '系统深+青瓷静石浅', sys: 'dark', mode: '浅色', fam: '青瓷静石', expectDark: false },
    { name: '系统浅+青瓷静石深', sys: 'light', mode: '深色', fam: '青瓷静石', expectDark: true },
  ];

  for (const c of cases) {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, colorScheme: c.sys });
    try {
      const page = await ctx.newPage();
      await openHome(page);
      await switchTheme(page, c.mode, c.fam);

      const snap = await page.evaluate(() => {
        const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
        const g = cvs.getContext('2d', { willReadFrequently: true });
        const norm = (col) => {
          g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = col; g.fillRect(0, 0, 1, 1);
          const d = g.getImageData(0, 0, 1, 1).data;
          return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
        };
        const html = document.documentElement;
        const rootCs = getComputedStyle(html);
        const selBg = getComputedStyle(document.body, '::selection').backgroundColor;
        const thumbBg = getComputedStyle(document.body, '::-webkit-scrollbar-thumb').backgroundColor;
        const bodyBg = norm(getComputedStyle(document.body).backgroundColor);
        return {
          dataTheme: html.getAttribute('data-theme'),
          colorScheme: rootCs.colorScheme,
          bodyBg,
          selBg: norm(selBg),
          thumbBg: norm(thumbBg),
          selRaw: selBg,
        };
      });

      const expected = c.expectDark ? 'dark' : 'light';
      const bodyLum = relLum(parseRgba(snap.bodyBg));
      expect(c.expectDark ? bodyLum < 0.25 : bodyLum > 0.75, `${c.name} 画布亮度 ${bodyLum.toFixed(3)} 与期望 ${c.expectDark ? '深色' : '浅色'} 不符`).toBe(true);
      if (c.mode === '跟随系统') {
        expect(snap.dataTheme === 'auto' || snap.dataTheme === expected, `${c.name} 跟随系统时 data-theme 应为 auto 或 ${expected}，实际：${snap.dataTheme}`).toBe(true);
      } else {
        expect(snap.dataTheme, `${c.name} data-theme 应为 ${expected}`).toBe(expected);
      }
      // 系统深 + App 显式浅 时，根 color-scheme 绝不应是 dark（否则滚动条/原生表单串色）
      if (c.expectDark) {
        expect(snap.colorScheme, `${c.name} 深色模式下 color-scheme 应包含 dark`).toContain('dark');
      } else {
        expect(snap.colorScheme, `${c.name} 浅色模式下 color-scheme 不应为 dark`).not.toBe('dark');
      }
      // 选区背景色透明度 > 0 且若在亮画布下，不能使用暗色半透明白高光（避免浅底白选区看不见）
      const selCol = parseRgba(snap.selBg);
      if (selCol.a > 0.02) {
        const comp = compositeOver(selCol, parseRgba(snap.bodyBg));
        expect(rgbDist(comp, parseRgba(snap.bodyBg)), `${c.name} 选区与画布应可区分`).toBeGreaterThan(8);
      }
    } finally {
      await ctx.close();
    }
  }
});

test('T12 [B-THEME-2] 悬停态浅暗深亮清晰可辨；设置诊断状态块深色无刺眼白亮底且对比度 ≥ 4.5:1', async ({ page }) => {
  await openHome(page);
  // 1) 悬停顶栏主题按钮与侧栏「文件」按钮
  for (const [mode, fam, expectDark] of [['浅色', '默认', false], ['深色', '默认', true], ['深色', '靛青工坊', true], ['深色', '松烟苔绿', true]]) {
    await switchTheme(page, mode, fam);
    const btn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: '外观' }).first();
    await page.mouse.move(10, 10);
    await page.waitForTimeout(220);
    const before = await normalizeColorInPage(page, await btn.evaluate((el) => getComputedStyle(el).backgroundColor));
    await btn.hover();
    await page.waitForTimeout(220);
    const after = await normalizeColorInPage(page, await btn.evaluate((el) => getComputedStyle(el).backgroundColor));
    const canvas = await normalizeColorInPage(page, await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
    const lBefore = relLum(compositeOver(parseRgba(before), parseRgba(canvas)));
    const lAfter = relLum(compositeOver(parseRgba(after), parseRgba(canvas)));
    expect(Math.abs(lAfter - lBefore), `${mode}/${fam} 悬停顶栏按钮应有明显亮度变化（${lBefore.toFixed(3)} -> ${lAfter.toFixed(3)}）`).toBeGreaterThan(0.015);
    if (expectDark) {
      expect(lAfter, `${mode}/${fam} 深色模式悬停态应变亮`).toBeGreaterThan(lBefore);
    } else {
      expect(lAfter, `${mode}/${fam} 浅色模式悬停态应变暗`).toBeLessThan(lBefore);
    }
    await page.mouse.move(10, 10);
  }

  // 2) 打开设置 → 环境诊断区（夹具含损坏 agent 触发语义告警/错误状态块）
  await page.locator('[data-cgui="settings-btn"]').first().click();
  await expect(page.getByPlaceholder(/搜索设置/).first()).toBeVisible({ timeout: 10_000 });
  const envTab = page.getByRole('tab', { name: /^环境$/ }).or(page.locator('button').filter({ hasText: /^环境$/ })).first();
  await envTab.click();
  await expect(page.getByText(/r323-broken-agent\.md/).first()).toBeVisible({ timeout: 10_000 });

  for (const [mode, fam, expectDark] of [['浅色', '默认', false], ['深色', '默认', true], ['深色', '靛青工坊', true]]) {
    await page.keyboard.press('Escape').catch(() => {});
    await switchTheme(page, mode, fam);
    await page.locator('[data-cgui="settings-btn"]').first().click();
    await expect(page.getByPlaceholder(/搜索设置/).first()).toBeVisible({ timeout: 10_000 });
    await envTab.click();
    await expect(page.getByText(/r323-broken-agent\.md/).first()).toBeVisible({ timeout: 10_000 });

    const badges = await page.evaluate(() => {
      const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
      const g = cvs.getContext('2d', { willReadFrequently: true });
      const norm = (col) => {
        g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = col; g.fillRect(0, 0, 1, 1);
        const d = g.getImageData(0, 0, 1, 1).data;
        return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
      };
      const items = [...document.querySelectorAll('span, div')].filter((e) => {
        const t = e.textContent?.trim() || '';
        if (!(t.length > 0 && t.length <= 24 && e.children.length === 0 && /警告|异常|损坏|错误|生效|正常|只读/.test(t) && e.getBoundingClientRect().width > 0)) return false;
        const selfAlpha = Number((norm(getComputedStyle(e).backgroundColor).match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/) || [])[1] || 0);
        return selfAlpha >= 0.04;
      }).slice(0, 20);
      return items.map((e) => {
        const chain = [];
        for (let p = e; p; p = p.parentElement) chain.push(norm(getComputedStyle(p).backgroundColor));
        return { text: e.textContent.trim(), fg: norm(getComputedStyle(e).color), chain };
      });
    });
    expect(badges.length, `${mode}/${fam} 设置页应采到至少 2 个带语义底色的状态徽章`).toBeGreaterThanOrEqual(2);
    for (const b of badges) {
      let bg = { r: 255, g: 255, b: 255, a: 1 };
      const canvas = parseRgba(b.chain[b.chain.length - 1]);
      for (const cStr of b.chain) {
        const c = parseRgba(cStr);
        if (c.a >= 0.05) { bg = compositeOver(c, canvas.a > 0 ? canvas : { r: expectDark ? 22 : 250, g: expectDark ? 22 : 250, b: expectDark ? 25 : 251, a: 1 }); break; }
      }
      if (expectDark) {
        expect(relLum(bg), `${mode}/${fam} 徽章「${b.text}」深色下不得出现刺眼白亮底块（lum=${relLum(bg).toFixed(2)}）`).toBeLessThanOrEqual(0.42);
      }
      const cr = contrastRatio(parseRgba(b.fg), bg);
      expect(cr, `${mode}/${fam} 状态文字「${b.text}」对比度应 ≥ 4.5:1，实测 ${cr.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('T13 [B-THEME-3] 切换晴空与绯砂赤墨后语义强调色随主题更新，核心定位锚点保持不变', async ({ page }) => {
  await openHome(page);
  const readAccentAndAnchors = () => page.evaluate(() => ({
    accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim(),
    anchors: ['topbar', 'theme-btn', 'sidebar', 'panel-dock', 'settings-btn', 'home']
      .filter((k) => Boolean(document.querySelector(`[data-cgui="${k}"]`))),
  }));
  await switchTheme(page, '浅色', '晴空');
  const sky = await readAccentAndAnchors();
  await switchTheme(page, '浅色', '绯砂赤墨');
  const verm = await readAccentAndAnchors();
  expect(sky.accent, '晴空与绯砂赤墨的强调色应随主题联动变化').not.toBe(verm.accent);
  expect(sky.anchors).toEqual(['topbar', 'theme-btn', 'sidebar', 'panel-dock', 'settings-btn', 'home']);
  expect(verm.anchors).toEqual(['topbar', 'theme-btn', 'sidebar', 'panel-dock', 'settings-btn', 'home']);
});

test('T14 [B-THEME-4] 固定深底 HTML 代码块与跟随主题 Python 代码块选区色互不干扰且高对比可读', async ({ page }) => {
  await openDemoSession(page);
  await switchTheme(page, '浅色', '默认');
  // 切换 HTML 围栏到「代码」视图（如存在切换按钮）
  const codeTab = page.getByRole('button', { name: '代码', exact: true }).first();
  if (await codeTab.isVisible().catch(() => false)) {
    await codeTab.click();
    await page.waitForTimeout(150);
  }
  const selInfo = await page.evaluate(() => {
    const cvs = document.createElement('canvas'); cvs.width = 1; cvs.height = 1;
    const g = cvs.getContext('2d', { willReadFrequently: true });
    const norm = (col) => {
      g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = col; g.fillRect(0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const pres = [...document.querySelectorAll('pre')];
    const py = pres.find((p) => p.innerText.includes('format_typography'));
    const html = pres.find((p) => p.innerText.includes('fixed-dark-sample'));
    const grab = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const sel = getComputedStyle(el, '::selection');
      return {
        bg: norm(cs.backgroundColor),
        selBg: norm(sel.backgroundColor),
        selFg: norm(sel.color),
      };
    };
    return { py: grab(py), html: grab(html) };
  });
  expect(selInfo.py, '应存在跟随主题的 python 代码块').not.toBeNull();
  expect(selInfo.html, '应存在固定深底的 html 代码块').not.toBeNull();
  expect(relLum(parseRgba(selInfo.py.bg)), '浅色主题下 python 代码块应为浅底').toBeGreaterThan(0.6);
  expect(relLum(parseRgba(selInfo.html.bg)), '浅色主题下 html 代码块应保持固定深底').toBeLessThan(0.25);
  const pySelComp = compositeOver(parseRgba(selInfo.py.selBg), parseRgba(selInfo.py.bg));
  const htmlSelComp = compositeOver(parseRgba(selInfo.html.selBg), parseRgba(selInfo.html.bg));
  expect(contrastRatio(parseRgba(selInfo.py.selFg), pySelComp), '浅色代码块选区对比度应 ≥ 4.5').toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(parseRgba(selInfo.html.selFg), htmlSelComp), '深底代码块选区对比度应 ≥ 4.5').toBeGreaterThanOrEqual(4.5);
  expect(selInfo.py.selBg, '跟随主题代码块与固定深底代码块选区色应互不相同').not.toBe(selInfo.html.selBg);
});

// ───────────────────────── 四、全视口与桌面端原生交互边界 ─────────────────────────

test('T15 [B-DESK-1] 桌面与移动视口禁用整页橡皮筋回弹，消息流与宽代码块内部滚动仍正常', async ({ page }) => {
  await openDemoSession(page);
  for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(100);
    const os = await page.evaluate(() => ({
      html: getComputedStyle(document.documentElement).overscrollBehavior,
      body: getComputedStyle(document.body).overscrollBehavior,
    }));
    expect(os.html, `${vp.width}×${vp.height} 根节点 overscroll-behavior 应为 none`).toBe('none');
    expect(os.body, `${vp.width}×${vp.height} body overscroll-behavior 应为 none`).toBe('none');
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  const scrollCheck = await page.evaluate(() => {
    const pre = [...document.querySelectorAll('pre')].find((p) => p.innerText.includes('veryLongLineForHorizontalScroll'));
    let preScrolled = false;
    if (pre) {
      const target = [pre, pre.querySelector('code'), pre.parentElement].find((el) => el && el.scrollWidth > el.clientWidth + 20);
      if (target) {
        target.scrollLeft = 100;
        preScrolled = target.scrollLeft > 0;
      }
    }
    const vScroll = [...document.querySelectorAll('div, main, section')].find((el) => {
      const ov = getComputedStyle(el).overflowY;
      return (ov === 'auto' || ov === 'scroll') && el.scrollHeight > el.clientHeight + 40 && el.querySelector('.markdown-content');
    });
    let msgScrolled = false;
    if (vScroll) {
      const prev = vScroll.scrollTop;
      vScroll.scrollTop = prev === 0 ? 120 : 0;
      msgScrolled = vScroll.scrollTop !== prev;
    }
    return { preScrolled, msgScrolled };
  });
  expect(scrollCheck.preScrolled, '宽代码块应支持横向滚动').toBe(true);
  expect(scrollCheck.msgScrolled, '长消息列表应支持纵向滚动').toBe(true);
});

test('T16 [B-DESK-2a] 顶栏按钮、侧栏导航与快捷按钮、选项卡及面板分隔拖柄禁止误选文字 (user-select: none)', async ({ page }) => {
  await openDemoSession(page);
  // 打开右侧「文件」面板以检查面板分隔拖柄
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  await page.waitForTimeout(250);

  const report = await page.evaluate(() => {
    const pickUs = (el) => {
      const cs = getComputedStyle(el);
      return cs.userSelect || cs.webkitUserSelect || '';
    };
    const items = [];
    for (const b of document.querySelectorAll('[data-cgui="topbar"] button')) {
      items.push({ grp: 'topbar-btn', label: (b.innerText || b.getAttribute('aria-label') || b.title).trim().slice(0, 20), us: pickUs(b) });
    }
    for (const b of document.querySelectorAll('aside button')) {
      const label = (b.innerText || b.getAttribute('aria-label') || b.title).trim().slice(0, 20);
      // 排除版本号文本按钮（T17 检查它必须可选）
      if (/^\d+\.\d+\.\d+/.test(label)) continue;
      items.push({ grp: 'sidebar-btn', label, us: pickUs(b) });
    }
    for (const h of document.querySelectorAll('[title*="拖动调节"], .cgui-resizer')) {
      items.push({ grp: 'resizer', label: h.getAttribute('title') || h.className, us: pickUs(h) });
    }
    return items;
  });
  expect(report.length, '应采到纯交互控件样本').toBeGreaterThan(5);
  const bad = report.filter((i) => i.us !== 'none');
  expect(bad, `纯交互控件与拖柄 user-select 应为 none，不符合项：${JSON.stringify(bad.slice(0, 12))}`).toEqual([]);
});

test('T17 [B-DESK-2b] 侧栏版本号、正文、代码块与输入框保持可选并可真实建立非空选区', async ({ page }) => {
  await openDemoSession(page);
  const checks = await page.evaluate(() => {
    const pickUs = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return cs.userSelect || cs.webkitUserSelect || '';
    };
    const versionEl = [...document.querySelectorAll('aside button, aside span')].find((e) => /^\d+\.\d+\.\d+/.test(e.textContent?.trim() || ''));
    const md = document.querySelector('.markdown-content p');
    const code = document.querySelector('pre code');
    const search = document.querySelector('[data-cgui="sidebar-search"] input, input[placeholder*="搜索"]');
    const composer = document.querySelector('[data-cgui="composer"] textarea, [data-cgui="composer"] [contenteditable="true"], textarea');
    return {
      version: pickUs(versionEl),
      md: pickUs(md),
      code: pickUs(code),
      search: pickUs(search),
      composer: pickUs(composer),
    };
  });
  for (const [k, v] of Object.entries(checks)) {
    if (v === null) continue;
    expect(v, `${k} 的 user-select 不应为 none`).not.toBe('none');
  }
  expect(checks.version, '侧栏版本号元素应存在且不为 none').not.toBeNull();

  // 在正文段落与版本号上真实建立 Range 选区，验证 window.getSelection() 返回非空文本
  const selectedText = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.markdown-content p')].find((p) => p.innerText.includes('R323_SELECT_ANCHOR'));
    if (!el) return '';
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  });
  expect(selectedText, '聊天正文应能正常选中复制').toContain('R323_SELECT_ANCHOR');
});

test('T18 [B-DESK-3] 减弱动态效果偏好下过渡降级为静止或瞬时切换', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await ctx.newPage();
    await openHome(page);
    const durations = await page.evaluate(() => {
      const els = [...document.querySelectorAll('[data-cgui="topbar"] button, aside button, [data-cgui="theme-btn"]')].slice(0, 12);
      return els.map((e) => {
        const cs = getComputedStyle(e);
        return {
          text: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 16),
          transition: cs.transitionDuration,
          animation: cs.animationDuration,
        };
      });
    });
    expect(durations.length).toBeGreaterThan(0);
    const slow = durations.filter((d) => {
      const maxT = Math.max(...d.transition.split(',').map((s) => parseFloat(s) || 0));
      return maxT > 0.01;
    });
    expect(slow, `prefers-reduced-motion: reduce 下过渡时长应降级为瞬时（≤ 0.01s），实际：${JSON.stringify(slow)}`).toEqual([]);
  } finally {
    await ctx.close();
  }
});

// ───────────────────────── 五、错误契约与非越界不变性 ─────────────────────────

test('T19 [ERR-1] 本地 woff2 全部 404 时平滑回退系统字体，主界面可见不白屏无脚本错误', async ({ page, context }) => {
  await context.route(/\.woff2(\?|$)/i, (r) => r.fulfill({ status: 404, body: 'not found' }));
  await openHome(page);
  await expect(page.locator('[data-cgui="home-input"]').first()).toBeVisible({ timeout: 10_000 });
  const textLen = await page.evaluate(() => (document.body.innerText || '').trim().length);
  expect(textLen, '字体缺失时主界面仍应正常显示文本').toBeGreaterThan(10);
});

test('T20 [ERR-2] 恶意/超长/控制字符 cgui-reading-font 值拒绝拼入样式并回退 DM Sans，未设置时不写默认值', async ({ page }) => {
  const payloads = [
    'foo";background:red;"',
    'Arial; } body { display: none',
    'x) url(https://evil.example/a.woff2',
    'bad\\name',
    'bad\nname',
    'A'.repeat(200),
  ];
  for (const p of payloads) {
    await openHome(page, { initStorage: { [READING_FONT_KEY]: p } });
    const state = await page.evaluate(() => ({
      reading: getComputedStyle(document.documentElement).getPropertyValue('--font-reading').trim(),
      styleAttr: document.documentElement.getAttribute('style') || '',
    }));
    expect(firstFontFamily(state.reading), `恶意存储值 ${JSON.stringify(p)} 应安全回退至 DM Sans，实际：${state.reading}`).toBe('dm sans');
    expect(state.styleAttr, `恶意存储值 ${JSON.stringify(p)} 不得拼入 style 属性`).not.toContain('evil.example');
    expect(state.styleAttr, `恶意存储值 ${JSON.stringify(p)} 不得拼入 display: none`).not.toContain('display: none');
    expect(state.styleAttr, `恶意存储值 ${JSON.stringify(p)} 不得拼入 background:red`).not.toContain('background:red');
  }

  // 未存储时打开首页不得主动写入默认值
  await openHome(page);
  expect(await page.evaluate(() => localStorage.getItem('cgui-reading-font'))).toBeNull();
});

test('T21 [ERR-2b] localStorage 读取与写入抛 SecurityError 时不阻断首屏渲染', async ({ page }) => {
  await page.addInitScript(() => {
    const origGet = Storage.prototype.getItem;
    const origSet = Storage.prototype.setItem;
    Storage.prototype.getItem = function (k) {
      if (k === 'cgui-reading-font') throw new DOMException('blocked', 'SecurityError');
      return origGet.call(this, k);
    };
    Storage.prototype.setItem = function (k, v) {
      if (k === 'cgui-reading-font') throw new DOMException('blocked', 'SecurityError');
      return origSet.call(this, k, v);
    };
  });
  await openHome(page);
  await expect(page.locator('[data-cgui="home-input"]').first()).toBeVisible({ timeout: 10_000 });
});

test('T22 [ERR-3] 非越界不变性：默认缩放倍率 1.2、双层顶栏结构与零外网请求', async ({ page }) => {
  const foreignUrls = [];
  page.on('request', (r) => {
    if (/^https?:/i.test(r.url()) && new URL(r.url()).host !== LOCAL_HOST) foreignUrls.push(r.url());
  });
  page.on('websocket', (ws) => {
    if (/^wss?:/i.test(ws.url()) && new URL(ws.url()).host !== LOCAL_HOST) foreignUrls.push(ws.url());
  });
  await openHome(page);
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => ({
    zoom: getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom').trim(),
    hasTopbar: Boolean(document.querySelector('[data-cgui="topbar"]')),
    hasSidebar: Boolean(document.querySelector('[data-cgui="sidebar"]')),
    hasDock: Boolean(document.querySelector('[data-cgui="panel-dock"]')),
  }));
  expect(info.zoom, '默认界面缩放倍率应维持 1.2').toBe('1.2');
  expect(info.hasTopbar && info.hasSidebar && info.hasDock, '核心布局锚点应保持存在').toBe(true);
  expect(foreignUrls, '全流程不应发起任何外网域名请求').toEqual([]);
});
