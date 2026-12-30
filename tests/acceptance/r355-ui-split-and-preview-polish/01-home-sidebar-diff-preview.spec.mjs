// r355-ui-split-and-preview-polish 纯黑盒 UI 验收（一）：T01–T04（覆盖 R355-01..R355-07）
// 1) 首页顶栏下方严格居中（R355-01）+ 古诗词按自然日固定不自动轮播（R355-02）
// 2) 侧栏会话行悬停操作组实底不透字（R355-03）+ 外观→界面「显示对话头像」左侧图标（R355-07）
// 3) 可批注 Diff 3 列网格同行不折行（R355-04）+ 点击更改汇总卡展开同文件全部修改（R355-05）
// 4) 右侧本地 HTML 预览点击 # 页内锚点平滑滚动不白屏且不降级沙箱（R355-06）
import fs from 'node:fs';
import path from 'node:path';
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  bootApp,
  openNewChatHome,
  openSessionByTitle,
  openAppearancePopover,
  closeAppearancePopover,
  switchThemeMode,
  clickQuickTool,
  parseRgba,
  measureBox,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'r355-part1' });
  ws = srv.createWorkspace('r355-p1', { initGit: true });

  // 准备 T04 使用的带页内 # 锚点本地 HTML 文件
  const htmlContent = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>R355 锚点测试页</title></head>',
    '<body style="margin:0;padding:24px;font-family:sans-serif;">',
    '  <nav style="position:sticky;top:0;background:#fff;padding:12px 0;">',
    '    <a id="nav-download" href="#download-section">跳转到下载区</a>',
    '    <a id="nav-top" href="#">回到顶部</a>',
    '  </nav>',
    '  <h1 id="hero-title">R355_ANCHOR_HERO_TITLE</h1>',
    '  <div style="height:2200px;background:linear-gradient(#eef,#dde);padding:20px;">MIDDLE_SPACER_BLOCK</div>',
    '  <section id="download-section" style="padding:32px;min-height:400px;background:#f5f5f5;">',
    '    <h2>R355_DOWNLOAD_TARGET_HEADING</h2>',
    '    <p>锚点目标正文内容仍然完整存在。</p>',
    '  </section>',
    '</body>',
    '</html>',
  ].join('\n');
  fs.writeFileSync(path.join(ws.cwd, 'guide-anchor.html'), htmlContent, 'utf8');

  // 准备 T03 使用的源码文件及同名异目录文件（覆盖 R355-05 同文件全展 + 同名异目录防误展）
  fs.mkdirSync(path.join(ws.cwd, 'alt'), { recursive: true });
  fs.writeFileSync(
    path.join(ws.cwd, 'src', 'app.js'),
    [
      'export function greet(name) {',
      '  const prefix = "hi";',
      '  return `${prefix} ${name}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ws.cwd, 'alt', 'app.js'),
    'export const altApp = "v2";\n',
    'utf8',
  );
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T01 [R355-01 / R355-02] 首页在顶栏下方严格垂直居中，古诗词按自然日固定且不自动轮播、点击换句与跨日更新正常', async ({ page, browser }) => {
  await page.clock.install({ time: new Date('2026-06-15T10:00:00') });
  await bootApp(page, srv.base, { cleanStorage: true });
  const shell = await openNewChatHome(page);

  // 1) R355-01：1440×900 首页顶栏下方可用容器内，主舞台上下留白严格对称（|topGap - bottomGap| <= 16px）且无多余滚条
  await page.waitForTimeout(200);
  const geom = await shell.evaluate((el) => {
    const stage = el.querySelector('.cgui-home-stage');
    if (!stage) return null;
    const sr = el.getBoundingClientRect();
    const cr = stage.getBoundingClientRect();
    return {
      shellH: sr.height,
      scrollH: el.scrollHeight,
      clientH: el.clientHeight,
      topGap: cr.top - sr.top,
      bottomGap: sr.bottom - cr.bottom,
    };
  });
  expect(geom, '首页须挂载 .cgui-home-stage').toBeTruthy();
  expect(geom.scrollH - geom.clientH, '1440×900 首页默认态不应出现垂直溢出滚条').toBeLessThanOrEqual(4);
  expect(
    Math.abs(geom.topGap - geom.bottomGap),
    `首页舞台在顶栏下方所在面板须严格垂直居中（topGap=${geom.topGap.toFixed(1)}px, bottomGap=${geom.bottomGap.toFixed(1)}px）`,
  ).toBeLessThanOrEqual(16);

  // 兼容验证：点展 30 天用量热力图时，顶部徽标 Δy === 0.0px 零位移
  const emblemBefore = await measureBox(page.getByTestId('home-emblem').first(), 'home-emblem');
  const usageToggle = page.getByTestId('home-usage-toggle').first();
  await expect(usageToggle, '首页默认态须渲染 30 天用量热力图切换按钮').toBeVisible({ timeout: 8_000 });
  await usageToggle.click();
  await page.waitForTimeout(150);
  const emblemAfter = await measureBox(page.getByTestId('home-emblem').first(), 'home-emblem');
  expect(Math.abs(emblemAfter.y - emblemBefore.y), '展开用量热力图时首页顶部徽标须零位移').toBeLessThanOrEqual(1.5);
  await usageToggle.click();

  // 2) R355-02：古诗词不随 14s 自动轮播，点击可手动换句且不连重
  const poetryBar = page.getByTestId('home-poetry-bar').first();
  await expect(poetryBar, '首页底部须展示古诗词条').toBeVisible({ timeout: 10_000 });
  const initialLine = (await poetryBar.locator('.cgui-poetry-line').innerText()).trim();
  expect(initialLine.length, '当日古诗词不得为空').toBeGreaterThanOrEqual(4);

  // 快进 22 秒（超过原 14_000ms 自动轮播周期）→ 绝不自动切换
  await page.clock.fastForward(22_000);
  await page.waitForTimeout(100);
  const after22s = (await poetryBar.locator('.cgui-poetry-line').innerText()).trim();
  expect(after22s, '古诗词按自然日固定，经过 22 秒后绝不应自动轮播换句').toBe(initialLine);

  // 点击手动换句仍可用且不与上一句重复
  await poetryBar.click();
  await page.waitForTimeout(100);
  const clickedLine = (await poetryBar.locator('.cgui-poetry-line').innerText()).trim();
  expect(clickedLine, '手动点击古诗词条须切换为不同一句').not.toBe(initialLine);

  // 3) 同一自然日重新打开页面须确定性展示同一句；跨连续多个自然日须随日期切换
  const readDailyPoetryAt = async (isoTime) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const p = await ctx.newPage();
    try {
      await p.clock.install({ time: new Date(isoTime) });
      await bootApp(p, srv.base, { cleanStorage: true });
      await openNewChatHome(p);
      const bar = p.getByTestId('home-poetry-bar').first();
      await expect(bar).toBeVisible({ timeout: 10_000 });
      return (await bar.locator('.cgui-poetry-line').innerText()).trim();
    } finally {
      await ctx.close();
    }
  };

  const sameDayAgain = await readDailyPoetryAt('2026-06-15T10:30:00');
  expect(sameDayAgain, '同一自然日重新打开首页须确定性显示相同的当日诗句').toBe(initialLine);

  const day2 = await readDailyPoetryAt('2026-06-16T10:00:00');
  const day3 = await readDailyPoetryAt('2026-06-17T10:00:00');
  const day4 = await readDailyPoetryAt('2026-06-18T10:00:00');
  const uniqueDays = new Set([initialLine, day2, day3, day4]);
  expect(
    uniqueDays.size,
    `跨自然日须按天更新诗句（4 天采样结果：${[...uniqueDays].join(' | ')}）`,
  ).toBeGreaterThanOrEqual(3);
});

test('T02 [R355-03 / R355-07] 侧栏会话悬停操作组具备实底防重影遮罩，外观→界面「显示对话头像」左侧具对齐图标', async ({ page }) => {
  const longTitle = '这是一个用于黑盒验收的超长侧栏会话标题用来验证悬停归档删除更多按钮绝不会透出底层文字产生重影现象';
  const idleLongTitle = '这是未选中状态的超长侧栏会话标题用来验证非选中行悬停操作组同样具备完整不透明实底不透字';
  const sess = srv.seedSession(ws, {
    title: longTitle,
    turns: [{ q: '测试超长标题', a: 'LONG_TITLE_OK' }],
  });
  const idleSess = srv.seedSession(ws, {
    title: idleLongTitle,
    ageMs: 120_000,
    turns: [{ q: '未选中测试', a: 'IDLE_LONG_TITLE_OK' }],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  const row = await openSessionByTitle(page, '这是一个用于黑盒验收的超长侧栏会话标题', {
    workspaceName: ws.name,
    waitText: 'LONG_TITLE_OK',
  });
  const idleRow = page.locator('[data-cgui="session-row"]').filter({ hasText: '这是未选中状态的超长侧栏会话标题' }).first();
  await expect(idleRow, '侧栏须展示未选中超长标题会话行').toBeVisible({ timeout: 8_000 });

  // 辅助：检查悬停态 [data-cgui="session-actions"] 具备完全不透明实底（alpha >= 0.99）且不会把按钮本身淡化
  const assertOpaqueActions = async (targetRow, themeLabel) => {
    await targetRow.hover();
    await page.waitForTimeout(120);
    const actions = targetRow.locator('[data-cgui="session-actions"]').first();
    await expect(actions, `${themeLabel}: 悬停会话行须显示操作按钮组`).toBeVisible({ timeout: 6_000 });
    const styleInfo = await actions.evaluate((el) => {
      const cs = getComputedStyle(el);
      const before = getComputedStyle(el, '::before');
      const childBgs = Array.from(el.children).map((c) => getComputedStyle(c).backgroundColor);
      return {
        bg: cs.backgroundColor,
        bgImg: cs.backgroundImage,
        opacity: Number(cs.opacity || 0),
        beforeBg: before.backgroundColor,
        beforeImg: before.backgroundImage,
        beforeW: parseFloat(before.width || '0') || 0,
        childBgs,
      };
    });
    expect(styleInfo.opacity, `${themeLabel}: 悬停态操作组 opacity 须为 1`).toBeGreaterThanOrEqual(0.99);
    const selfAlpha = parseRgba(styleInfo.bg).a;
    expect(
      selfAlpha,
      `${themeLabel}: 会话悬停操作组容器自身须具 100% 不透明实底背景防遮字重影（实测 bg="${styleInfo.bg}"）`,
    ).toBeGreaterThanOrEqual(0.99);
  };

  await assertOpaqueActions(row, '浅色模式(选中行)');
  await assertOpaqueActions(idleRow, '浅色模式(未选中行)');
  await switchThemeMode(page, '深色');
  await assertOpaqueActions(row, '深色模式(选中行)');
  await assertOpaqueActions(idleRow, '深色模式(未选中行)');
  await switchThemeMode(page, '浅色');
  void idleSess;

  // R355-07：外观 → 界面「显示对话头像」左侧具前置 <svg> 图标，并与紧邻「纯聊天模式」图标水平对齐
  const pop = await openAppearancePopover(page, '界面');
  const avatarSwitch = pop.getByTestId('show-chat-avatar-toggle').first();
  const chatModeSwitch = pop.getByTestId('chat-mode-toggle').first();
  await expect(avatarSwitch, '外观→界面须显示「显示对话头像」开关').toBeVisible({ timeout: 6_000 });
  await expect(chatModeSwitch, '外观→界面须显示「纯聊天模式」开关').toBeVisible({ timeout: 6_000 });

  const avatarRow = avatarSwitch.locator('xpath=..');
  const avatarIcon = avatarRow.locator('svg').first();
  await expect(avatarIcon, '「显示对话头像」行左侧须展示前置 SVG 图标').toBeVisible({ timeout: 5_000 });

  const chatModeIcon = chatModeSwitch.locator('svg').first();
  await expect(chatModeIcon, '「纯聊天模式」行左侧须展示前置 SVG 图标').toBeVisible({ timeout: 5_000 });

  const avatarIconBox = await measureBox(avatarIcon, '显示对话头像图标');
  const chatIconBox = await measureBox(chatModeIcon, '纯聊天模式图标');
  expect(avatarIconBox.width, '图标宽须 >= 12px').toBeGreaterThanOrEqual(12);
  expect(avatarIconBox.height, '图标高须 >= 12px').toBeGreaterThanOrEqual(12);
  expect(
    Math.abs(avatarIconBox.x - chatIconBox.x),
    `「显示对话头像」图标 (x=${avatarIconBox.x}) 须与「纯聊天模式」图标 (x=${chatIconBox.x}) 水平对齐`,
  ).toBeLessThanOrEqual(4);
  expect(avatarIconBox.x, '图标须位于「显示对话头像」开关左侧').toBeLessThan((await measureBox(avatarSwitch, '开关')).x);

  await closeAppearancePopover(page);
  void sess;
});

test('T03 [R355-04 / R355-05] 点击回合更改文件卡展开同文件全部修改且不误展同名异目录，可批注 Diff 行严格 3 列同行不折行', async ({ page }) => {
  const targetFile = path.join(ws.cwd, 'src', 'app.js');
  const siblingSameNameFile = path.join(ws.cwd, 'alt', 'app.js');
  const sess = srv.seedSession(ws, {
    title: 'T03同文件两次修改与Diff网格对齐',
    turns: [
      {
        q: '请对 src/app.js 做两次修改，另改一下 alt/app.js',
        tools: [
          {
            id: 'toolu_r355_edit_1',
            name: 'Edit',
            input: {
              file_path: targetFile,
              old_string: '  return `hello ${name}`;',
              new_string: '  const prefix = "hi";\n  return `${prefix} ${name}`;',
            },
            result: 'File edited successfully',
          },
          {
            id: 'toolu_r355_edit_2',
            name: 'Edit',
            input: {
              file_path: targetFile,
              old_string: '// deprecated legacy comment line 1\n// deprecated legacy comment line 2',
              new_string: '',
            },
            result: 'File edited successfully',
          },
          {
            id: 'toolu_r355_edit_alt',
            name: 'Edit',
            input: {
              file_path: siblingSameNameFile,
              old_string: 'export const altApp = "v1";',
              new_string: 'export const altApp = "v2";',
            },
            result: 'File edited successfully',
          },
        ],
        a: '已完成 src/app.js 的两处编辑。',
      },
    ],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '的两处编辑。' });

  // 点击回复末尾更改汇总卡的「审查」按钮（默认定位首文件 src/app.js）
  const bar = page.getByTestId('turn-changed-files-bar').first();
  await expect(bar, '回复末尾须展示更改汇总卡 turn-changed-files-bar').toBeVisible({ timeout: 10_000 });
  await bar.getByTestId('turn-changed-files-review-btn').first().click();

  // R355-05：右侧审查面板须同时展开 src/app.js 的全部 2 条修改，且绝不误展同名异目录 alt/app.js
  const diffs = page.locator('.tc-diff');
  await expect(diffs, '同一文件 src/app.js 的 2 条修改须全部自动展开，且不得误展同名异目录 alt/app.js').toHaveCount(2, { timeout: 10_000 });

  // R355-04：可批注 Diff 行 (.tc-dl.tc-dl-annotatable) 须严格 3 列同行显示，代码正文绝不折到行号下方
  const annotatableRows = page.locator('.tc-dl.tc-dl-annotatable');
  await expect(annotatableRows.first(), '右侧审查 Diff 须渲染可批注行 .tc-dl.tc-dl-annotatable').toBeVisible({ timeout: 8_000 });
  const rowCount = await annotatableRows.count();
  expect(rowCount, '须至少渲染 3 行可批注 Diff').toBeGreaterThanOrEqual(3);

  for (let i = 0; i < Math.min(rowCount, 4); i += 1) {
    const row = annotatableRows.nth(i);
    const metrics = await row.evaluate((el) => {
      const gutter = el.querySelector('[data-testid="code-line-number"]');
      const sign = el.querySelector('.tc-sg');
      const text = el.querySelector('.tc-tx');
      if (!gutter || !sign || !text) return null;
      const gr = gutter.getBoundingClientRect();
      const sr = sign.getBoundingClientRect();
      const tr = text.getBoundingClientRect();
      const cols = getComputedStyle(el).gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length;
      return {
        cols,
        gutterY: gr.top,
        gutterX: gr.left,
        signY: sr.top,
        signX: sr.left,
        textY: tr.top,
        textX: tr.left,
        rowH: el.getBoundingClientRect().height,
      };
    });
    expect(metrics, `第 ${i + 1} 行须同时含行号、符号与代码正文`).toBeTruthy();
    expect(metrics.cols, `第 ${i + 1} 行网格列数须为 3 列（实测 ${metrics.cols} 列）`).toBe(3);
    expect(
      Math.abs(metrics.textY - metrics.signY),
      `第 ${i + 1} 行代码正文 (y=${metrics.textY}) 与 +/- 符号 (y=${metrics.signY}) 须在同一水平行`,
    ).toBeLessThanOrEqual(4);
    expect(
      Math.abs(metrics.signY - metrics.gutterY),
      `第 ${i + 1} 行 +/- 符号与行号须在同一水平行`,
    ).toBeLessThanOrEqual(4);
    expect(metrics.textX, `第 ${i + 1} 行代码正文须位于 +/- 符号右侧`).toBeGreaterThan(metrics.signX);
  }
});

test('T04 [R355-06] 右侧本地 HTML 预览点击页内 # 锚点平滑滚动到目标且不变白屏，同时严格保持无 allow-same-origin 沙箱', async ({ page }) => {
  const sess = srv.seedSession(ws, {
    title: 'T04右侧HTML预览锚点不白屏',
    turns: [{ q: '预览 guide-anchor.html', a: '已准备好 guide-anchor.html 供预览。' }],
  });

  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: '已准备好 guide-anchor.html 供预览。' });

  // 打开左侧快捷工具「文件」，在文件浏览器点击 guide-anchor.html 打开右侧 HTML 预览
  await clickQuickTool(page, '文件');
  const fileRow = page.getByText('guide-anchor.html', { exact: true }).first();
  await expect(fileRow, '文件浏览器须列出 guide-anchor.html').toBeVisible({ timeout: 10_000 });
  await fileRow.click();

  const iframe = page.locator('iframe[srcdoc]').first();
  await expect(iframe, '右侧预览面板须挂载 srcDoc HTML 预览 iframe').toBeVisible({ timeout: 12_000 });

  const sandboxBefore = await iframe.getAttribute('sandbox');
  expect(sandboxBefore, '预览 iframe 须配置 sandbox').toBeTruthy();
  expect(sandboxBefore, '预览 iframe sandbox 严禁包含 allow-same-origin').not.toMatch(/\ballow-same-origin\b/i);

  const frame = page.frameLocator('iframe[srcdoc]').first();
  await expect(frame.locator('#hero-title'), 'HTML 预览首屏标题须正常渲染').toContainText('R355_ANCHOR_HERO_TITLE', { timeout: 10_000 });
  await expect(frame.locator('#nav-download'), 'HTML 预览页内锚点链接须可见').toBeVisible({ timeout: 8_000 });

  // 真实点击 <a href="#download-section">
  await frame.locator('#nav-download').click();
  await page.waitForTimeout(450);

  // 1) 绝不白屏：目标节点与正文仍在 DOM 且可见
  await expect(frame.locator('#download-section'), '点击 # 锚点后目标区块必须仍在页面内且可见，绝不变白屏').toBeVisible({ timeout: 6_000 });
  await expect(frame.locator('#download-section')).toContainText('R355_DOWNLOAD_TARGET_HEADING');

  // 2) 页面确实向下滚动到目标附近
  const scrollAfterJump = await frame.locator('body').evaluate(() => ({
    scrollY: window.scrollY || document.documentElement.scrollTop || 0,
    textLen: (document.body?.innerText || '').trim().length,
  }));
  expect(scrollAfterJump.textLen, '点击 # 锚点后文档正文长度不得归零').toBeGreaterThan(30);
  expect(scrollAfterJump.scrollY, `点击 #download-section 后须滚动至目标区块附近（实测 scrollY=${scrollAfterJump.scrollY}）`).toBeGreaterThan(500);

  // 3) 点击 href="#" 回到顶部同样不白屏且滚回顶部附近
  await frame.locator('#nav-top').click();
  await page.waitForTimeout(450);
  await expect(frame.locator('#hero-title'), '点击 href="#" 回顶后页面内容仍须完整存在').toBeVisible({ timeout: 6_000 });
  const scrollAfterTop = await frame.locator('body').evaluate(() => window.scrollY || document.documentElement.scrollTop || 0);
  expect(scrollAfterTop, `点击 href="#" 后应滚回顶部附近（实测 scrollY=${scrollAfterTop}）`).toBeLessThan(120);

  // 4) 沙箱隔离仍保持原强度
  const sandboxAfter = await iframe.getAttribute('sandbox');
  expect(sandboxAfter, '跳转后 sandbox 仍严禁包含 allow-same-origin').not.toMatch(/\ballow-same-origin\b/i);
});
