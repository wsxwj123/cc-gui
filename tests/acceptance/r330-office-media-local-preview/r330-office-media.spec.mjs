// r330-office-media-local-preview Playwright Chromium 纯黑盒 UI 验收测试（10 条：U01–U10）
// 依据：.devflow/r330-office-media-local-preview-接口.md（第 1、6 节）
// 原则：仅通过公开 DOM / ARIA / data-cgui / data-testid / getComputedStyle / 网络观测交互，不导入源码、不 mock 内部层。
import { test as base, expect } from '@playwright/test';

const BASE = process.env.R330_BASE_URL || 'http://127.0.0.1:6711';
const BASE_ORIGIN = new URL(BASE).origin;
const HOME_DIR = process.env.R330_HOME || '';
const WS_DIR = process.env.R330_WS_DIR || '';

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const externalRequests = [];
    page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
    page.on('request', (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url)) {
        try {
          const origin = new URL(url).origin;
          if (origin !== BASE_ORIGIN) {
            externalRequests.push({ method: req.method(), url, resourceType: req.resourceType() });
          }
        } catch {
          externalRequests.push({ method: req.method(), url, resourceType: req.resourceType() });
        }
      }
    });
    await use(page);
    expect(pageErrors, '宿主页不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(externalRequests, '纯本地离线预览期间严禁向外部站点发起任何 HTTP/HTTPS 请求').toEqual([]);
  },
});

// ---------------------------------------------------------------------------
// 独立颜色与 WCAG 对比度工具（黑盒 DOM 计算样式采样）
// ---------------------------------------------------------------------------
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
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.722 * ch(c.b);
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function sampleEffectiveContrast(locator) {
  const info = await locator.evaluate((el) => {
    const normalize = (c) => {
      const cvs = document.createElement('canvas');
      cvs.width = 1;
      cvs.height = 1;
      const ctx = cvs.getContext('2d');
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    };
    const fg = normalize(getComputedStyle(el).color);
    const bgs = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      bgs.push(normalize(getComputedStyle(cur).backgroundColor));
      cur = cur.parentElement;
    }
    return { fg, bgs, text: (el.textContent || '').trim().slice(0, 40) };
  });
  let bg = { r: 255, g: 255, b: 255, a: 1 };
  for (let i = info.bgs.length - 1; i >= 0; i -= 1) {
    bg = compositeOver(parseRgba(info.bgs[i]), bg);
  }
  const fg = compositeOver(parseRgba(info.fg), bg);
  return { ratio: contrastRatio(fg, bg), fg, bg, text: info.text };
}

// ---------------------------------------------------------------------------
// 公开 UI 交互助手
// ---------------------------------------------------------------------------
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

async function openDemoSession(page) {
  await stubUpdateEndpoints(page);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch {}
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow, '左侧栏应加载隔离测试工作区').toBeVisible({ timeout: 20_000 });
  await dismissOverlays(page);

  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
    await page.waitForTimeout(150);
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: /R330_DEMO_SESSION/ }).first()
    .or(page.locator('aside').getByRole('button', { name: /R330_DEMO_SESSION/ }).first());
  await expect(sessRow, '侧栏应列出预置演示会话 R330_DEMO_SESSION').toBeVisible({ timeout: 15_000 });
  await sessRow.click();
  await expect(page.locator('[data-cgui="composer"]').first(), '会话输入区应加载可见').toBeVisible({ timeout: 15_000 });
  await dismissOverlays(page);
}

/** 定位并打开右侧文件浏览器面板。 */
async function openFileBrowser(page) {
  const fbBtn = page.locator('button[title^="文件浏览器"]').first()
    .or(page.getByRole('button', { name: /^文件浏览器|^文件$/ }).first());
  await expect(fbBtn, '应可见「文件浏览器」入口按钮').toBeVisible({ timeout: 15_000 });
  const pressed = await fbBtn.getAttribute('aria-pressed');
  if (pressed !== 'true') {
    await fbBtn.click();
    await page.waitForTimeout(250);
  }
  await expect(page.getByText('readme.md', { exact: true }).first(), '文件浏览器应列出工作区文件 readme.md').toBeVisible({ timeout: 15_000 });
}

/** 获取右侧功能面板根容器（位于垂直拖拽分隔条右侧）。 */
function rightPanelLocator(page) {
  return page.locator('[role="separator"][aria-orientation="vertical"]').last().locator('xpath=following-sibling::*[1]');
}

/** 在文件浏览器中点击指定文件（若当前处于预览视图则先返回列表或直接点击文件行）。 */
async function openWorkspaceFile(page, fileName) {
  const panel = rightPanelLocator(page);
  const fileRow = panel.getByText(fileName, { exact: true }).first();
  if (!(await fileRow.isVisible().catch(() => false))) {
    // 若当前在文件预览态，尝试点返回按钮或关闭预览回到文件树
    const backBtn = panel.getByRole('button', { name: /返回|关闭预览|关闭|文件列表/ }).first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
      await page.waitForTimeout(180);
    }
  }
  await expect(fileRow, `文件浏览器应列出工作区文件 ${fileName}`).toBeVisible({ timeout: 12_000 });
  await fileRow.scrollIntoViewIfNeeded();
  await fileRow.click();
  await page.waitForTimeout(250);
  return panel;
}

async function switchThemeMode(page, modeLabel) {
  const pop = page.locator('[role="tablist"]', { hasText: '配色' }).locator('..');
  if (!(await pop.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="theme-btn"]').first().click();
    await expect(pop, '主题弹层应可见').toBeVisible({ timeout: 8_000 });
  }
  await pop.getByRole('tab', { name: '配色', exact: true }).click();
  await pop.getByRole('button', { name: modeLabel, exact: true }).click();
  await page.waitForTimeout(150);
  await page.locator('[data-cgui="theme-btn"]').first().click();
  await page.waitForTimeout(150);
}

// ===========================================================================
// U01 [回归守卫] 既有文本/Markdown、PNG 图片预览与 Artifacts 抽屉核心文本制品回归（修前必绿）
// ===========================================================================
test('U01 [回归守卫] 文件浏览器既有 Markdown/PNG 预览正常，Artifacts 抽屉不混入工作区临时二进制文件', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);

  // 1) 既有 Markdown 文件预览正常显示，并保留编辑入口
  const panel = await openWorkspaceFile(page, 'readme.md');
  await expect(panel, 'readme.md 内容应渲染可见').toContainText('OK_README', { timeout: 10_000 });
  await expect(panel.getByRole('button', { name: /编辑/ }).first(), '常规文本文件应保留「编辑」入口').toBeVisible({ timeout: 8_000 });

  // 2) 既有 PNG 图片预览正常加载
  await openWorkspaceFile(page, 'sample.png');
  const img = panel.locator('img').first();
  await expect(img, 'sample.png 应渲染 <img>').toBeVisible({ timeout: 10_000 });
  await expect.poll(
    () => img.evaluate((el) => el.complete && el.naturalWidth > 0),
    { timeout: 10_000, message: 'sample.png 应完成解码且 naturalWidth > 0' },
  ).toBe(true);

  // 3) Artifacts 抽屉回归：仅含会话写入的 guide.md，不混入临时二进制文件
  const artBtn = page.getByTestId('session-artifacts-btn').first();
  await expect(artBtn, '会话头制品抽屉按钮应可见').toBeVisible({ timeout: 10_000 });
  await artBtn.click();
  const artPanel = page.getByTestId('artifacts-panel');
  await expect(artPanel, 'Artifacts 抽屉应展开').toBeVisible({ timeout: 10_000 });
  const artList = page.getByTestId('artifact-list');
  await expect(artList, '应包含会话写入的 guide.md').toContainText('guide.md', { timeout: 10_000 });
  for (const binName of ['report.docx', 'workbook.xlsx', 'clip.mp4', 'tone.wav', 'audio-only.webm']) {
    await expect(artList, `会话制品列表不得混入工作区临时二进制文件 ${binName}`).not.toContainText(binName);
  }
});

// ===========================================================================
// U02 [正常主路径 + 安全] .docx 本地离线预览、只读按钮保护、占位卡片、链接安全与零 XSS/外网
// ===========================================================================
test('U02 [正常主路径] 文件浏览器预览 .docx：富文本/合并表/内嵌图/占位卡/只读保护/复制文本与零外网 XSS', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);
  const panel = await openWorkspaceFile(page, 'report.docx');

  // 绝不得显示“二进制文件 · 不渲染预览”
  await expect(panel).not.toContainText('二进制文件 · 不渲染预览');
  await expect(panel, '应渲染 .docx 主标题与分页后正文').toContainText('R330 主标题演示', { timeout: 12_000 });
  await expect(panel).toContainText('第二级章节');
  await expect(panel).toContainText('无序列表项目一');
  await expect(panel).toContainText('分页后正文结束');

  // 只读工具栏保护：隐藏「编辑」和通用「复制全文/位图」，保留「用默认App打开」和「复制文本」
  await expect(panel.getByRole('button', { name: /^编辑$/ }), '.docx 预览必须隐藏「编辑」按钮').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /复制全文|复制位图/ }), '.docx 预览必须隐藏通用「复制全文/位图」按钮').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first(), '须保留「用默认App打开」按钮').toBeVisible();
  await expect(panel.getByRole('button', { name: /复制文本/ }).first(), '.docx 须提供纯前端「复制文本」操作').toBeVisible();

  // 合并单元格表格验证（colspan=2, rowspan=2）
  await expect(panel.locator('table').first(), '应渲染表格').toBeVisible();
  await expect(panel.locator('th[colspan="2"], td[colspan="2"]').filter({ hasText: '跨两列表头' }).first()).toBeVisible();
  await expect(panel.locator('td[rowspan="2"], th[rowspan="2"]').filter({ hasText: '跨两行首格' }).first()).toBeVisible();

  // 安全内嵌位图成功加载且指向 /api/files/office/asset
  const embeddedImg = panel.locator('img[src*="/api/files/office/asset"]').first();
  await expect(embeddedImg, '应渲染安全内嵌位图').toBeVisible({ timeout: 10_000 });
  await expect.poll(
    () => embeddedImg.evaluate((el) => el.complete && el.naturalWidth > 0),
    { timeout: 10_000, message: '内嵌 PNG 位图必须成功解码' },
  ).toBe(true);

  // 外链与不支持格式图片显示中文占位卡片
  await expect(panel, '外链图片应展示中文拦截占位卡片').toContainText(/已拦截外部图片|外部图片|纯离线预览/);
  await expect(panel, '不支持的 SVG 内嵌图应展示中文占位提示').toContainText(/不支持|SVG|占位/);

  // 安全超链接悬停提示完整目标地址；危险协议链接不可点击
  const safeLink = panel.getByText('安全外部链接').first();
  await expect(safeLink).toBeVisible();
  const safeTitle = await safeLink.evaluate((el) => el.getAttribute('title') || el.closest('a,button')?.getAttribute('title') || '');
  expect(safeTitle, '安全链接悬停 title 应提示完整目标 URL').toContain('https://example.com/r330-safe');

  const badJsLink = panel.getByText('危险JS链接').first();
  await expect(badJsLink).toBeVisible();
  const badHref = await badJsLink.evaluate((el) => el.closest('a')?.getAttribute('href') || '');
  expect(badHref, '被禁用协议链接不得渲染可点击 javascript: href').toBe('');

  // XSS 字符串原样呈现、宿主页零脚本执行
  await expect(panel).toContainText('<script>window.__r330Xss=1</script>');
  expect(await page.evaluate(() => window.__r330Xss), '文档内 XSS 文本绝不可执行').toBeUndefined();
});

// ===========================================================================
// U03 [正常主路径] .xlsx 离线预览、多 Sheet 切换、表头吸顶不透明、公式角标与复制 CSV
// ===========================================================================
test('U03 [正常主路径] 文件浏览器预览 .xlsx：多 Sheet 切换、格式化值、合并格、吸顶表头不透明与复制 CSV', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);
  const panel = await openWorkspaceFile(page, 'workbook.xlsx');

  await expect(panel).not.toContainText('二进制文件 · 不渲染预览');
  await expect(panel.getByRole('button', { name: /^编辑$/ }), '.xlsx 预览必须隐藏「编辑」按钮').toHaveCount(0);
  await expect(panel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first()).toBeVisible();
  await expect(panel.getByRole('button', { name: /CSV/i }).first(), '.xlsx 须提供「复制当页 CSV」轻量操作').toBeVisible();

  // 核心单元格、列标头、格式化值、日期、注音过滤、合并格、无缓存公式
  await expect(panel).toContainText('研发部门', { timeout: 12_000 });
  await expect(panel).toContainText('1,234.50');
  await expect(panel).toContainText('12.5%');
  await expect(panel).toContainText('2026-12-28');
  await expect(panel).toContainText('1900-02-29');
  await expect(panel).toContainText('#DIV/0!');
  await expect(panel).toContainText('东京');
  await expect(panel, '东亚注音不得混入页面显示').not.toContainText('トウキョウ');
  await expect(panel, '无缓存公式应展示公式文本').toContainText('SUM(A2:A5)');
  await expect(panel.locator('td[colspan="3"], th[colspan="3"]').first(), 'A1:C1 应渲染 3 列合并').toBeVisible();

  // 安全单元格超链接悬停提示完整 URL
  const cellLink = panel.getByText('安全超链格').first();
  await expect(cellLink).toBeVisible();
  const cellHrefTitle = await cellLink.evaluate((el) => el.getAttribute('title') || el.closest('a,button')?.getAttribute('title') || '');
  expect(cellHrefTitle).toContain('https://example.com/xlsx-safe');

  // 列标头吸顶不透明防透字检查
  const colHeader = panel.locator('thead th').filter({ hasText: /^A$/ }).first();
  await expect(colHeader, '应渲染列标头 A').toBeVisible();
  const headerAlpha = await colHeader.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d');
    ctx.fillStyle = getComputedStyle(el).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
  });
  expect(headerAlpha, '吸顶表头背景色必须不透明（防透字）').toBeGreaterThanOrEqual(0.95);

  // 切换至第二张 Sheet「隐藏表」
  const sheet2Tab = panel.getByRole('tab', { name: /隐藏表/ }).first()
    .or(panel.getByRole('button', { name: /隐藏表/ }).first());
  await expect(sheet2Tab, '应可见第二张 Sheet 页签「隐藏表」').toBeVisible();
  await sheet2Tab.click();
  await expect(panel, '切换页签后应显示隐藏表数据').toContainText('隐藏表首行数据', { timeout: 10_000 });
});

// ===========================================================================
// U04 [正常主路径] .xlsx 超大表分页控件（上一页、下一页、跳页、列翻页）
// ===========================================================================
test('U04 [正常主路径] 超大 .xlsx 表格展示当前行列范围与行翻页、跳页及列翻页交互', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);
  const panel = await openWorkspaceFile(page, 'large-grid.xlsx');

  await expect(panel).toContainText('R1C1', { timeout: 12_000 });
  await expect(panel, '应展示当前行范围或总行数信息').toContainText(/650|200/);

  // 下一页 -> 显示第 201 行数据
  const nextRowBtn = panel.getByRole('button', { name: /下一页/ }).first();
  await expect(nextRowBtn, '超大表应提供「下一页」按钮').toBeVisible();
  await nextRowBtn.click();
  await expect(panel, '点击下一页后应渲染 R201C1').toContainText('R201C1', { timeout: 10_000 });

  // 上一页 -> 回到 R1C1
  const prevRowBtn = panel.getByRole('button', { name: /上一页/ }).first();
  await expect(prevRowBtn).toBeEnabled();
  await prevRowBtn.click();
  await expect(panel, '点击上一页后应返回 R1C1').toContainText('R1C1', { timeout: 10_000 });

  // 列翻页 -> 显示第 51 列（AY 列，R1C51）
  const nextColBtn = panel.getByRole('button', { name: /下一列|列.*下一页|后.*列|右翻列|更多列/ }).first();
  await expect(nextColBtn, '超过默认列宽上限时应提供列翻页控件').toBeVisible();
  await nextColBtn.click();
  await expect(panel, '列翻页后应渲染第 51 列数据 R1C51').toContainText('R1C51', { timeout: 10_000 });
  await expect(panel.locator('thead th').filter({ hasText: /^AY$/ }).first(), '列翻页后列标头应出现 AY').toBeVisible();
});

// ===========================================================================
// U05 [正常主路径] 音视频预览（MP4/WAV/纯音频 WebM）、preload=metadata 与 Range 跳转
// ===========================================================================
test('U05 [正常主路径] 文件浏览器预览 MP4/WAV/纯音频 WebM：metadata 预加载、进度跳转与纯音频 WebM 识别', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);

  const mediaRequests = [];
  page.on('response', (res) => {
    if (res.url().includes('/api/files/read') && res.url().includes('raw=1')) {
      mediaRequests.push({ url: res.url(), status: res.status() });
    }
  });

  // 1) 视频 MP4
  const panel = await openWorkspaceFile(page, 'clip.mp4');
  await expect(panel).not.toContainText('二进制文件 · 不渲染预览');
  await expect(panel.getByRole('button', { name: /^编辑$/ })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first()).toBeVisible();
  const video = panel.locator('video').first();
  await expect(video, 'clip.mp4 应渲染 <video> 元素').toBeVisible({ timeout: 10_000 });
  await expect(video).toHaveAttribute('preload', 'metadata');
  await expect.poll(
    () => video.evaluate((v) => v.readyState >= 1 && v.videoWidth > 0),
    { timeout: 12_000, message: 'MP4 视频应成功加载元数据且具备视频尺寸' },
  ).toBe(true);

  // 2) 音频 WAV 与进度跳转
  await openWorkspaceFile(page, 'tone.wav');
  const audio = panel.locator('audio').first();
  await expect(audio, 'tone.wav 应渲染 <audio> 元素').toBeVisible({ timeout: 10_000 });
  await expect(audio).toHaveAttribute('preload', 'metadata');
  await expect.poll(
    () => audio.evaluate((a) => a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 0),
    { timeout: 10_000, message: 'WAV 音频应成功加载元数据' },
  ).toBe(true);
  await audio.evaluate((a) => { a.currentTime = Math.min(0.4, a.duration / 2); });
  await expect.poll(
    () => audio.evaluate((a) => a.currentTime),
    { timeout: 5_000, message: 'WAV 进度条跳转应生效' },
  ).toBeGreaterThan(0.1);
  expect(mediaRequests.some((r) => r.status === 200 || r.status === 206), '音视频应通过 /api/files/read?raw=1 成功加载').toBe(true);

  // 3) 纯音频 WebM 自动切换紧凑音频外观并提示「纯音频 WebM 媒体」
  await openWorkspaceFile(page, 'audio-only.webm');
  await expect(panel, '纯音轨 .webm 必须展示「纯音频 WebM 媒体」提示').toContainText('纯音频 WebM 媒体', { timeout: 12_000 });
  await expect(panel, '纯音频 WebM 不得误弹损坏错误卡片').not.toContainText(/无法播放|解码失败|重试/);
});

// ===========================================================================
// U06 [正常主路径] Artifacts 抽屉复用只读预览入口，无源码/对比按钮
// ===========================================================================
test('U06 [正常主路径] Artifacts 抽屉支持打开本地文件只读预览且隐藏源码/对比与编辑按钮', async ({ page }) => {
  await openDemoSession(page);
  const artBtn = page.getByTestId('session-artifacts-btn').first();
  await expect(artBtn).toBeVisible({ timeout: 12_000 });
  await artBtn.click();
  const artPanel = page.getByTestId('artifacts-panel');
  await expect(artPanel).toBeVisible({ timeout: 10_000 });

  // 按契约第 6 节第 1 条：制品预览区须提供打开本地文件预览入口并复用只读预览
  const openLocalEntry = artPanel.getByRole('button', { name: /打开本地文件|预览本地文件|本地文件预览/ }).first();
  await expect(openLocalEntry, 'Artifacts 抽屉须提供打开本地文件预览入口').toBeVisible({ timeout: 8_000 });
  await openLocalEntry.click();

  // 若弹出路径输入框或文件选择器，填入/选择工作区 report.docx
  const pathInput = page.locator('input[type="text"], input:not([type])').filter({ hasNotText: '' }).last();
  if (await pathInput.isVisible({ timeout: 1500 }).catch(() => false)) {
    await pathInput.fill(`${WS_DIR}/report.docx`);
    await page.keyboard.press('Enter');
  } else {
    const pickReport = page.getByText('report.docx', { exact: true }).first();
    await expect(pickReport, '本地文件选择列表中应可选中 report.docx').toBeVisible({ timeout: 8_000 });
    await pickReport.click();
  }

  await expect(artPanel, 'Artifacts 预览区应复用只读预览呈现 report.docx 内容').toContainText('R330 主标题演示', { timeout: 12_000 });
  await expect(artPanel.getByRole('button', { name: /^源码$|^对比$/ }), '办公文档/媒体在制品预览区不得出现「源码/对比」切换按钮').toHaveCount(0);
  await expect(artPanel.getByRole('button', { name: /^编辑$/ }), '不得出现「编辑」按钮').toHaveCount(0);
  await expect(artPanel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first()).toBeVisible();
});

// ===========================================================================
// U07 [错误路径] 加密/旧格式/损坏办公文档与损坏媒体展示清晰中文降级卡片
// ===========================================================================
test('U07 [错误路径] 加密/旧格式/损坏办公文档与损坏视频展示中文错误卡片、重试与用默认App打开', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);

  for (const [fileName, expectReasonRe] of [
    ['encrypted.docx', /加密|密码|受保护/],
    ['legacy.docx', /旧版|旧格式|不支持|\.doc/i],
    ['corrupt.xlsx', /损坏|无法解析|无效/],
  ]) {
    const panel = await openWorkspaceFile(page, fileName);
    await expect(panel).not.toContainText('二进制文件 · 不渲染预览');
    await expect(panel, `${fileName} 应显示对应中文错误原因`).toContainText(expectReasonRe, { timeout: 10_000 });
    await expect(panel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first(), `${fileName} 错误卡片应提供「用默认App打开」`).toBeVisible();
    if (HOME_DIR) {
      await expect(panel, `${fileName} 错误卡片不得泄露磁盘绝对路径`).not.toContainText(HOME_DIR);
    }
  }

  // 损坏视频 broken.mp4 降级卡片：含文件名、中文原因、「重试」与「用默认App打开」
  const panel = await openWorkspaceFile(page, 'broken.mp4');
  await expect(panel).not.toContainText('二进制文件 · 不渲染预览');
  await expect(panel, '损坏视频降级卡片须包含文件名 broken.mp4').toContainText('broken.mp4', { timeout: 12_000 });
  await expect(panel, '损坏视频降级卡片须包含中文原因').toContainText(/无法播放|损坏|编码|不支持|加载失败/);
  await expect(panel.getByRole('button', { name: /重试/ }).first(), '损坏视频降级卡片须提供「重试」按钮').toBeVisible();
  await expect(panel.getByRole('button', { name: /用默认App打开|用默认应用打开/ }).first(), '损坏视频降级卡片须提供「用默认App打开」按钮').toBeVisible();
});

// ===========================================================================
// U08 [错误路径/生命周期] 切换文件或关闭预览时立即停止并释放播放器，不弹假报错卡片
// ===========================================================================
test('U08 [错误路径] 音视频切换文件或关闭预览立即释放资源且绝不弹出假报错卡片', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);

  // 打开音频（契约要求 preload="metadata"）加载后迅速切走
  const panel = await openWorkspaceFile(page, 'tone.wav');
  const audio = panel.locator('audio').first();
  await expect(audio).toBeVisible({ timeout: 10_000 });
  await expect(audio, '音频播放器须按契约设置 preload="metadata"').toHaveAttribute('preload', 'metadata');
  await expect.poll(() => audio.evaluate((a) => a.readyState >= 1), { timeout: 10_000 }).toBe(true);
  await audio.evaluate((a) => { a.muted = true; a.play().catch(() => {}); });

  await openWorkspaceFile(page, 'readme.md');
  await expect(panel).toContainText('OK_README', { timeout: 10_000 });
  await page.waitForTimeout(450);
  const playingCount1 = await page.evaluate(() => [...document.querySelectorAll('audio, video')].filter((m) => !m.paused).length);
  expect(playingCount1, '切换文件后原音频播放器必须停止并释放').toBe(0);
  await expect(panel, '切走后不得弹出假报错卡片').not.toContainText(/无法播放|加载失败|重试/);

  // 打开视频后迅速关闭文件浏览器面板
  await openWorkspaceFile(page, 'clip.mp4');
  const video = panel.locator('video').first();
  await expect(video).toBeVisible({ timeout: 10_000 });
  await expect(video, '视频播放器须按契约设置 preload="metadata"').toHaveAttribute('preload', 'metadata');
  await expect.poll(() => video.evaluate((v) => v.readyState >= 1), { timeout: 10_000 }).toBe(true);
  await video.evaluate((v) => { v.muted = true; v.play().catch(() => {}); });

  const fbBtn = page.locator('button[title^="文件浏览器"]').first();
  await fbBtn.click();
  await page.waitForTimeout(500);
  const playingCount2 = await page.evaluate(() => [...document.querySelectorAll('audio, video')].filter((m) => !m.paused).length);
  expect(playingCount2, '关闭预览面板后原视频播放器必须停止并释放').toBe(0);
  await expect(page.locator('body'), '关闭预览后宿主页不得遗留假媒体报错弹窗').not.toContainText(/无法播放|解码失败/);
});

// ===========================================================================
// U09 [边界条件] 280px 窄侧栏下工具栏折行、内部滚动且面板整体无横向溢出或按钮裁切
// ===========================================================================
test('U09 [边界条件] 280px 窄侧栏预览 .docx / .xlsx / 音频无整体横向溢出或按钮裁切', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDemoSession(page);
  await openFileBrowser(page);

  // 通过垂直分隔条将右侧面板拖窄至 280px
  const resizer = page.locator('[role="separator"][aria-orientation="vertical"]').last();
  await expect(resizer, '应存在右侧面板垂直拖拽分隔条').toBeVisible({ timeout: 10_000 });
  const rBox = await resizer.boundingBox();
  expect(rBox).toBeTruthy();
  const targetX = 1280 - 280;
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetX, rBox.y + rBox.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(250);

  const panel = rightPanelLocator(page);
  const pBox = await panel.boundingBox();
  expect(pBox, '右侧面板应可见').toBeTruthy();
  expect(pBox.width, `右侧面板拖至最窄后应在 280px 级窄栏区间（实际 ${pBox.width}px）`).toBeLessThanOrEqual(320);

  for (const [fileName, readyText] of [
    ['report.docx', 'R330 主标题演示'],
    ['workbook.xlsx', '研发部门'],
    ['tone.wav', null],
  ]) {
    await openWorkspaceFile(page, fileName);
    if (readyText) {
      await expect(panel).toContainText(readyText, { timeout: 12_000 });
    } else {
      await expect(panel.locator('audio').first()).toBeVisible({ timeout: 10_000 });
    }

    const geometry = await panel.evaluate((root) => {
      const rect = root.getBoundingClientRect();
      const overflowPx = root.scrollWidth - root.clientWidth;
      const clippedButtons = [];
      for (const btn of root.querySelectorAll('button')) {
        const b = btn.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) continue;
        // 跳过位于自带横向滚动条容器（如 Sheet 页签栏）内的按钮
        let inHScroll = false;
        let p = btn.parentElement;
        while (p && p !== root) {
          const ox = getComputedStyle(p).overflowX;
          if ((ox === 'auto' || ox === 'scroll') && p.scrollWidth > p.clientWidth + 2) {
            inHScroll = true;
            break;
          }
          p = p.parentElement;
        }
        if (inHScroll) continue;
        if (b.right > rect.right + 2 || b.left < rect.left - 2) {
          clippedButtons.push({ text: (btn.textContent || btn.title || '').trim(), right: b.right, panelRight: rect.right });
        }
      }
      return { overflowPx, clippedButtons };
    });
    expect(geometry.overflowPx, `280px 窄栏预览 ${fileName} 面板整体不得产生横向溢出`).toBeLessThanOrEqual(2);
    expect(geometry.clippedButtons, `280px 窄栏预览 ${fileName} 工具栏按钮不得被裁切`).toEqual([]);
  }
});

// ===========================================================================
// U10 [边界条件] 明暗双主题下 .docx 正文/占位、.xlsx 表头与错误卡片高对比度清晰可读
// ===========================================================================
test('U10 [边界条件] 明暗双主题下 .docx 正文/占位卡、.xlsx 表头与错误卡片均保持高对比度可读', async ({ page }) => {
  await openDemoSession(page);
  await openFileBrowser(page);

  for (const modeLabel of ['浅色', '深色']) {
    await switchThemeMode(page, modeLabel);

    // 1) .docx 正文与占位卡片
    const panel = await openWorkspaceFile(page, 'report.docx');
    const docxTextEl = panel.getByText('R330 主标题演示').first();
    await expect(docxTextEl).toBeVisible({ timeout: 10_000 });
    const docxContrast = await sampleEffectiveContrast(docxTextEl);
    expect(docxContrast.ratio, `${modeLabel}主题 .docx 正文对比度过低 (${docxContrast.ratio.toFixed(2)})`).toBeGreaterThanOrEqual(3.0);

    const phEl = panel.getByText(/已拦截外部图片|外部图片|纯离线预览/).first();
    await expect(phEl).toBeVisible({ timeout: 8_000 });
    const phContrast = await sampleEffectiveContrast(phEl);
    expect(phContrast.ratio, `${modeLabel}主题 .docx 占位卡片对比度过低 (${phContrast.ratio.toFixed(2)})`).toBeGreaterThanOrEqual(3.0);

    // 2) .xlsx 表头与单元格
    await openWorkspaceFile(page, 'workbook.xlsx');
    const thEl = panel.locator('thead th').filter({ hasText: /^A$/ }).first();
    await expect(thEl).toBeVisible({ timeout: 10_000 });
    const thContrast = await sampleEffectiveContrast(thEl);
    expect(thContrast.ratio, `${modeLabel}主题 .xlsx 表头对比度过低 (${thContrast.ratio.toFixed(2)})`).toBeGreaterThanOrEqual(3.0);

    // 3) 错误卡片
    await openWorkspaceFile(page, 'encrypted.docx');
    const errEl = panel.getByText(/加密|密码|受保护/).first();
    await expect(errEl).toBeVisible({ timeout: 10_000 });
    const errContrast = await sampleEffectiveContrast(errEl);
    expect(errContrast.ratio, `${modeLabel}主题错误卡片对比度过低 (${errContrast.ratio.toFixed(2)})`).toBeGreaterThanOrEqual(3.0);
  }
});
