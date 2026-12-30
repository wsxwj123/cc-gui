// r354-typography-file-links-and-turn-footer 纯黑盒验收（一）：B01–B03
// 覆盖：全站四级字阶与三档行高（含 1×/2× DPI 与零纵向裁切）、原冻结页与核心小图标清零及更改文件汇总卡、
//       首页输入框底栏 4×3 组合与 280px 极窄自适应
import fs from 'node:fs';
import path from 'node:path';
import { startIsolatedServer } from './helpers/harness.mjs';
import {
  test,
  expect,
  ALL_17_SETTINGS_LABELS,
  bootApp,
  openSessionByTitle,
  openNewChatHome,
  openSettingsModal,
  openSettingsCategory,
  closeSettingsModal,
  switchFontScale,
  switchDensity,
  clickQuickTool,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'r354-s1-typo',
    initialSettings: { model: 'claude-sonnet-4-6', env: {} },
  });
  ws = srv.createWorkspace('r354-typo-ws', { initGit: true, inHome: true });

  const appFile = path.join(ws.cwd, 'src', 'app.js');
  fs.writeFileSync(appFile, 'export function greet(name) {\n  return `hello r354 ${name}`;\n}\n');

  mainSess = srv.seedSession(ws, {
    title: 'B01字阶行高与卡片巡检会话',
    turns: [
      {
        q: '检查全站四级字阶、三档行高、图标尺寸与更改文件汇总卡片',
        tools: [
          {
            id: 'toolu_r354_b01_edit',
            name: 'Edit',
            input: { file_path: appFile, old_string: 'hello ${name}', new_string: 'hello r354 ${name}' },
            result: 'Edited src/app.js',
          },
        ],
        a: [
          '### 核心段落标题',
          '',
          'R354_B01_PROSE_BODY 这是一段用于测量默认字号、四档缩放比例与三档紧凑度正文行高的对话正文段落，包含多行自然折行内容以核验计算行高比是否严格满足紧密、标准、宽松三档契约。',
          '',
          '第二段正文用于核验段落间排版呼吸感与无截断行为。',
        ].join('\n'),
        usage: { input_tokens: 3200, output_tokens: 680, cache_read_input_tokens: 8400 },
        durationMs: 2400,
      },
    ],
  });
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

async function measureTypographySnapshot(page) {
  return page.evaluate(() => {
    const px = (el) => (el ? parseFloat(getComputedStyle(el).fontSize || '0') : 0);
    const prose = document.querySelector('[data-cgui="message-assistant"] .markdown-content p');
    const proseCs = prose ? getComputedStyle(prose) : null;
    const proseFs = proseCs ? parseFloat(proseCs.fontSize || '0') : 0;
    const proseLh = proseCs ? parseFloat(proseCs.lineHeight || '0') : 0;

    const sessRow = document.querySelector('[data-cgui="session-row"]');
    const sessTitle = sessRow
      ? ([...sessRow.querySelectorAll('span')].find((s) => (s.textContent || '').includes('B01') && s.children.length === 0) || sessRow)
      : null;

    const changedToggle = document.querySelector('[data-testid="turn-changed-files-toggle"]');
    const reviewBtn = document.querySelector('[data-testid="turn-changed-files-review-btn"]');
    const timeEl = document.querySelector('[data-testid="session-row-time"]');
    const usageEl = document.querySelector('[data-cgui="usage-line"]');

    const modal = document.querySelector('[data-testid="settings-modal-panel"]');
    const modalHeading = modal ? modal.querySelector('h1, h2, h3') : null;
    const formLabel = modal ? modal.querySelector('label') : null;

    return {
      modalTitleFs: px(modalHeading),
      formLabelFs: px(formLabel),
      proseFs,
      proseLh,
      proseLhRatio: proseFs > 0 && proseLh > 0 ? Number((proseLh / proseFs).toFixed(4)) : 0,
      sessFs: px(sessTitle),
      changedToggleFs: px(changedToggle),
      reviewBtnFs: px(reviewBtn),
      timeFs: px(timeEl),
      usageFs: px(usageEl),
    };
  });
}

async function auditControlsLineHeightAndClipping(page, scopeSelectors) {
  return page.evaluate((selectors) => {
    const issues = [];
    for (const sel of selectors) {
      const root = document.querySelector(sel);
      if (!root) continue;
      const controls = root.querySelectorAll('button, a, label, h1, h2, h3, [role="tab"], [role="option"], input[type="text"]');
      for (const el of controls) {
        if (el.closest('svg, .sr-only, [aria-hidden="true"]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 12 || rect.height < 12) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) continue;
        const txt = (el.innerText || el.textContent || '').trim();
        if (!txt) continue;
        const fs = parseFloat(cs.fontSize || '0');
        const lh = parseFloat(cs.lineHeight || '0');
        if (fs >= 12 && Number.isFinite(lh) && lh > 0 && lh < fs * 1.15 - 0.1) {
          issues.push({ kind: 'lineHeight', sel, text: txt.slice(0, 24), fs: Number(fs.toFixed(2)), lh: Number(lh.toFixed(2)) });
        }
        const overflowY = el.scrollHeight - el.clientHeight;
        if (el.clientHeight > 0 && overflowY > 1.5 && (cs.overflowY === 'hidden' || cs.overflowY === 'clip')) {
          issues.push({ kind: 'clipY', sel, text: txt.slice(0, 24), scrollH: el.scrollHeight, clientH: el.clientHeight });
        }
      }
    }
    return issues.slice(0, 15);
  }, scopeSelectors);
}

test('B01 全站四级字阶、四档字号等比缩放、三档正文行高与 1×/2× DPI 零纵向裁切', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R354_B01_PROSE_BODY' });
  await clickQuickTool(page, '文件');
  await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 10_000 });

  // 1) 默认 md (1×) 档：验证主标题≈16px、正文≈14px、常规 UI≈13.5px（会话名 [13.25, 14.25]）、元信息≈12px
  const baseMain = await measureTypographySnapshot(page);
  expect(baseMain.proseFs, `md 档对话正文应约 14px，实测 ${baseMain.proseFs}px`).toBeGreaterThanOrEqual(13.75);
  expect(baseMain.proseFs).toBeLessThanOrEqual(14.25);
  expect(baseMain.sessFs, `md 档会话名称应在 [13.25, 14.25]px，实测 ${baseMain.sessFs}px`).toBeGreaterThanOrEqual(13.25);
  expect(baseMain.sessFs).toBeLessThanOrEqual(14.25);
  expect(baseMain.changedToggleFs, `md 档改动汇总条常规 UI 字号应约 13.5–14px，实测 ${baseMain.changedToggleFs}px`).toBeGreaterThanOrEqual(13.25);
  expect(baseMain.changedToggleFs).toBeLessThanOrEqual(14.25);
  expect(baseMain.reviewBtnFs, `md 档审查按钮字号应约 13.5–14px，实测 ${baseMain.reviewBtnFs}px`).toBeGreaterThanOrEqual(13.25);
  expect(baseMain.reviewBtnFs).toBeLessThanOrEqual(14.25);
  expect(baseMain.timeFs, `md 档时间戳元信息应约 12px，实测 ${baseMain.timeFs}px`).toBeGreaterThanOrEqual(11.75);
  expect(baseMain.timeFs).toBeLessThanOrEqual(12.5);
  expect(baseMain.usageFs, `md 档用量摘要元信息应约 12px，实测 ${baseMain.usageFs}px`).toBeGreaterThanOrEqual(11.75);
  expect(baseMain.usageFs).toBeLessThanOrEqual(12.5);

  await openSettingsModal(page, '常规');
  const baseModal = await measureTypographySnapshot(page);
  expect(baseModal.modalTitleFs, `md 档设置弹窗主标题应约 16px，实测 ${baseModal.modalTitleFs}px`).toBeGreaterThanOrEqual(15.5);
  expect(baseModal.modalTitleFs).toBeLessThanOrEqual(16.5);
  const clipIssuesMd = await auditControlsLineHeightAndClipping(page, [
    '[data-cgui="sidebar"]',
    '[data-cgui="topbar"]',
    'main',
    '[data-testid="right-panel-shell"]',
    '[data-testid="settings-modal-panel"]',
  ]);
  expect(clipIssuesMd, `md 档迁移区域控件行高须 >=1.15× 且无纵向裁切，命中：${JSON.stringify(clipIssuesMd)}`).toEqual([]);
  await closeSettingsModal(page);

  // 2) 三档紧凑度（紧密 / 标准 / 宽松）对话正文行高严格单调递增：1.56 / 1.64 / 1.74，全档落在 [1.55, 1.75]
  const densityTargets = [
    { label: '紧密', expected: 1.56 },
    { label: '标准', expected: 1.64 },
    { label: '宽松', expected: 1.74 },
  ];
  const lhRatios = [];
  for (const d of densityTargets) {
    await switchDensity(page, d.label);
    const snap = await measureTypographySnapshot(page);
    expect(snap.proseLhRatio, `紧凑度「${d.label}」正文行高比须落在 [1.55, 1.75]，实测 ${snap.proseLhRatio}`).toBeGreaterThanOrEqual(1.55);
    expect(snap.proseLhRatio).toBeLessThanOrEqual(1.75);
    expect(Math.abs(snap.proseLhRatio - d.expected), `紧凑度「${d.label}」正文行高比应贴合 ${d.expected} (±0.025)，实测 ${snap.proseLhRatio}`).toBeLessThanOrEqual(0.025);
    lhRatios.push(snap.proseLhRatio);
  }
  expect(lhRatios[0], `正文行高须严格单调递增：紧密(${lhRatios[0]}) < 标准(${lhRatios[1]}) < 宽松(${lhRatios[2]})`).toBeLessThan(lhRatios[1]);
  expect(lhRatios[1]).toBeLessThan(lhRatios[2]);
  await switchDensity(page, '标准');

  // 3) 四档字号（小 0.9× / 标准 1.0× / 大 1.125× / 特大 1.25×）四级字阶等比缩放且零裁切
  const scales = [
    { label: '小', factor: 0.9 },
    { label: '标准', factor: 1.0 },
    { label: '大', factor: 1.125 },
    { label: '特大', factor: 1.25 },
  ];
  const tierSnaps = [];
  for (const sc of scales) {
    await switchFontScale(page, sc.label);
    const s = await measureTypographySnapshot(page);
    expect(s.proseFs / baseMain.proseFs, `字号「${sc.label}」正文缩放比应接近 ${sc.factor}`).toBeCloseTo(sc.factor, 1);
    expect(s.sessFs / baseMain.sessFs, `字号「${sc.label}」常规 UI(会话名)缩放比应接近 ${sc.factor}`).toBeCloseTo(sc.factor, 1);
    expect(s.timeFs / baseMain.timeFs, `字号「${sc.label}」元信息缩放比应接近 ${sc.factor}`).toBeCloseTo(sc.factor, 1);
    const clips = await auditControlsLineHeightAndClipping(page, ['[data-cgui="sidebar"]', '[data-cgui="topbar"]', 'main']);
    expect(clips, `字号「${sc.label}」控件不得纵向裁切或行高不足：${JSON.stringify(clips)}`).toEqual([]);
    tierSnaps.push(s);
  }
  for (let i = 1; i < tierSnaps.length; i += 1) {
    expect(tierSnaps[i].proseFs).toBeGreaterThan(tierSnaps[i - 1].proseFs);
    expect(tierSnaps[i].sessFs).toBeGreaterThan(tierSnaps[i - 1].sessFs);
    expect(tierSnaps[i].timeFs).toBeGreaterThan(tierSnaps[i - 1].timeFs);
  }
  await switchFontScale(page, '标准');

  // 4) 1× DPI 独立上下文复验四级字阶、三档行高与零纵向裁切（与默认 2× DPI 构成双 DPI 覆盖）
  const ctx1x = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  try {
    const p1x = await ctx1x.newPage();
    await bootApp(p1x, srv.base, { cleanStorage: true });
    await openSessionByTitle(p1x, mainSess.title, { workspaceName: ws.name, waitText: 'R354_B01_PROSE_BODY' });
    const s1x = await measureTypographySnapshot(p1x);
    expect(s1x.proseFs, `1× DPI 下正文应约 14px，实测 ${s1x.proseFs}`).toBeGreaterThanOrEqual(13.75);
    expect(s1x.proseFs).toBeLessThanOrEqual(14.25);
    expect(s1x.sessFs, `1× DPI 下会话名应在 [13.25, 14.25]，实测 ${s1x.sessFs}`).toBeGreaterThanOrEqual(13.25);
    expect(s1x.sessFs).toBeLessThanOrEqual(14.25);
    expect(Math.abs(s1x.proseLhRatio - 1.64), `1× DPI 下标准档行高应贴合 1.64，实测 ${s1x.proseLhRatio}`).toBeLessThanOrEqual(0.025);
    const clips1x = await auditControlsLineHeightAndClipping(p1x, ['[data-cgui="sidebar"]', '[data-cgui="topbar"]', 'main']);
    expect(clips1x, `1× DPI 下控件不得出现行高不足或纵向裁切：${JSON.stringify(clips1x)}`).toEqual([]);
  } finally {
    await ctx1x.close();
  }
});

test('B02 原冻结页清零 <12px 微字、核心改造区清零 8–12px 小图标与更改文件汇总卡片升级', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R354_B01_PROSE_BODY' });

  const scanSub12Text = async (scopeSelector) => page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return [];
    const bad = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || '').trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (el.closest('svg, script, style, .sr-only, [aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) continue;
      const fs = parseFloat(cs.fontSize || '0');
      if (fs > 0 && fs < 11.75) {
        bad.push({ text: txt.slice(0, 28), fs: Number(fs.toFixed(2)), tag: el.tagName });
      }
    }
    return bad.slice(0, 12);
  }, scopeSelector);

  const scanTinyIcons = async (scopeSelector) => page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return [];
    const bad = [];
    for (const svg of root.querySelectorAll('svg')) {
      // 豁免非功能装饰/版画/折线图/第三方图表/品牌标识
      if (svg.closest('[data-testid="home-emblem"], [data-testid="home-usage-toggle"], [data-testid="home-usage-slot"], .recharts-wrapper, [data-brand-logo]')) {
        continue;
      }
      const r = svg.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cs = getComputedStyle(svg);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) continue;
      const maxDim = Math.max(r.width, r.height);
      const minDim = Math.min(r.width, r.height);
      // 排除 <=7px 状态圆点与非等比窄装饰条
      if (maxDim <= 7.4 || minDim < 5) continue;
      if (maxDim >= 8 && maxDim <= 12.4) {
        const host = svg.closest('button, a, [role="tab"], [data-testid]') || svg.parentElement;
        bad.push({
          w: Number(r.width.toFixed(2)),
          h: Number(r.height.toFixed(2)),
          ctx: (host?.getAttribute('data-testid') || host?.getAttribute('aria-label') || host?.textContent || '').trim().slice(0, 28),
        });
      }
    }
    return bad.slice(0, 15);
  }, scopeSelector);

  // 1) 检查更改文件汇总卡片高度、主审查按钮高度、字号（13.5–14px）与图标（15–16px）
  const changedBar = page.getByTestId('turn-changed-files-bar').first();
  await expect(changedBar, '应呈现更改文件汇总卡片').toBeVisible({ timeout: 10_000 });
  const toggleBtn = changedBar.getByTestId('turn-changed-files-toggle').first();
  const reviewBtn = changedBar.getByTestId('turn-changed-files-review-btn').first();

  const barMetrics = await changedBar.evaluate((bar) => {
    const toggle = bar.querySelector('[data-testid="turn-changed-files-toggle"]');
    const review = bar.querySelector('[data-testid="turn-changed-files-review-btn"]');
    const barRect = bar.getBoundingClientRect();
    const revRect = review ? review.getBoundingClientRect() : null;
    const svgs = [...bar.querySelectorAll('svg')].map((s) => {
      const sr = s.getBoundingClientRect();
      return Math.max(sr.width, sr.height);
    }).filter((d) => d > 0);
    return {
      barHeight: barRect.height,
      reviewHeight: revRect ? revRect.height : 0,
      toggleFs: toggle ? parseFloat(getComputedStyle(toggle).fontSize || '0') : 0,
      reviewFs: review ? parseFloat(getComputedStyle(review).fontSize || '0') : 0,
      minSvg: svgs.length ? Math.min(...svgs) : 0,
      maxSvg: svgs.length ? Math.max(...svgs) : 0,
    };
  });
  expect(barMetrics.barHeight, `更改文件汇总卡片高度应约 32px (>=30px)，实测 ${barMetrics.barHeight}px`).toBeGreaterThanOrEqual(30);
  expect(barMetrics.reviewHeight, `更改文件主审查按钮高度应约 32px (29.5..38px)，实测 ${barMetrics.reviewHeight}px`).toBeGreaterThanOrEqual(29.5);
  expect(barMetrics.reviewHeight).toBeLessThanOrEqual(38);
  expect(barMetrics.toggleFs, `汇总卡片标题字号应约 13.5–14px，实测 ${barMetrics.toggleFs}px`).toBeGreaterThanOrEqual(13.25);
  expect(barMetrics.reviewFs, `主审查按钮字号应约 13.5–14px，实测 ${barMetrics.reviewFs}px`).toBeGreaterThanOrEqual(13.25);
  if (barMetrics.minSvg > 0) {
    expect(barMetrics.minSvg, `汇总卡片图标应升至 15–16px (>=14.5px)，实测 ${barMetrics.minSvg}px`).toBeGreaterThanOrEqual(14.5);
  }

  // 展开文件行检查行字号
  await toggleBtn.click();
  const fileRow = changedBar.getByTestId('turn-changed-file-row').first();
  await expect(fileRow).toBeVisible({ timeout: 6_000 });
  const rowFs = await fileRow.evaluate((el) => parseFloat(getComputedStyle(el).fontSize || '0'));
  expect(rowFs, `汇总卡片展开文件行字号应约 13.5–14px，实测 ${rowFs}px`).toBeGreaterThanOrEqual(13.25);

  // 2) 主界面核心区零 <12px 文本 & 零 8–12px 功能图标
  for (const [label, sel] of [
    ['左栏', '[data-cgui="sidebar"]'],
    ['顶栏', '[data-cgui="topbar"]'],
    ['消息流与输入区', 'main'],
  ]) {
    expect(await scanSub12Text(sel), `${label} 不得存在 <12px 微字`).toEqual([]);
    expect(await scanTinyIcons(sel), `${label} 不得存在 8–12px 细碎功能图标`).toEqual([]);
  }

  // 3) 右侧核心画布面板巡检
  for (const panelLabel of ['文件', '审查', '产物', '浏览器', '终端', '自动化', '生图']) {
    await clickQuickTool(page, panelLabel);
    await page.waitForTimeout(120);
    const shell = page.locator('[data-testid="right-panel-shell"]').first();
    if (await shell.isVisible().catch(() => false)) {
      expect(await scanSub12Text('[data-testid="right-panel-shell"]'), `右侧「${panelLabel}」面板不得存在 <12px 微字`).toEqual([]);
      expect(await scanTinyIcons('[data-testid="right-panel-shell"]'), `右侧「${panelLabel}」面板不得存在 8–12px 小图标`).toEqual([]);
    }
  }

  // 4) 设置中心全 17 页签巡检（含原 3 个历史冻结页：用量、扩展→插件市场、扩展→技能管理）
  const modal = await openSettingsModal(page);
  for (const label of ALL_17_SETTINGS_LABELS) {
    await openSettingsCategory(modal, label);
    await page.waitForTimeout(80);
    if (label === '扩展') {
      for (const sub of ['MCP', '技能', '插件']) {
        const subTab = modal.getByRole('tab', { name: sub, exact: true }).first()
          .or(modal.getByRole('button', { name: sub, exact: true }).first());
        if (await subTab.isVisible().catch(() => false)) {
          await subTab.click();
          await page.waitForTimeout(80);
        }
        expect(await scanSub12Text('[data-testid="settings-modal-panel"]'), `设置「扩展→${sub}」不得残留 <12px 微字`).toEqual([]);
        expect(await scanTinyIcons('[data-testid="settings-modal-panel"]'), `设置「扩展→${sub}」不得残留 8–12px 小图标`).toEqual([]);
      }
    } else {
      expect(await scanSub12Text('[data-testid="settings-modal-panel"]'), `设置「${label}」不得残留 <12px 微字`).toEqual([]);
      expect(await scanTinyIcons('[data-testid="settings-modal-panel"]'), `设置「${label}」不得残留 8–12px 小图标`).toEqual([]);
    }
  }
  await closeSettingsModal(page);
});

test('B03 首页输入框底栏 4×3（字号×紧凑度）防截断防溢出与 280px 极窄四档字号适应', async ({ page }) => {
  const ultraLongModel = 'thirdparty-org/very-long-custom-model-identifier-2026-v4-ultra-preview-extended';
  const provRes = await srv.api('POST', '/api/custom-providers', {
    name: 'R354-LongModel-Prov',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6838/v1',
    apiKey: 'sk-r354-long-model-key',
    models: [ultraLongModel],
  });
  expect([200, 201]).toContain(provRes.status);
  const longProvId = provRes.json?.provider?.id || provRes.json?.id;

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, srv.base, { cleanStorage: true });
  await openNewChatHome(page);

  const inspectHomeFooter = async (expectedModelRe, expectedPermRe) => page.evaluate(({ mSrc, pSrc }) => {
    const mRe = mSrc ? new RegExp(mSrc, 'i') : null;
    const pRe = pSrc ? new RegExp(pSrc, 'i') : null;
    const shell = document.querySelector('[data-testid="home-focus-shell"]');
    const input = document.querySelector('[data-cgui="home-input"]');
    if (!shell || !input) return { ok: false, reason: 'home shell or input missing' };
    // 向上找到包裹输入框与底栏的卡片容器，再找底栏行
    let card = input.parentElement;
    while (card && card !== shell && card.querySelectorAll('button').length < 2) {
      card = card.parentElement;
    }
    const buttons = card ? [...card.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= input.getBoundingClientRect().bottom - 4;
    }) : [];
    const footer = buttons.length ? buttons[0].closest('div') : card;
    // 向上找到覆盖全部底栏按钮的直接容器
    let bar = footer;
    while (bar && bar !== card && !buttons.every((b) => bar.contains(b))) {
      bar = bar.parentElement;
    }
    if (!bar) bar = card;

    const barRect = bar.getBoundingClientRect();
    const modelBtn = buttons.find((b) => (mRe ? mRe.test(b.textContent || '') : /claude|sonnet|opus|haiku|thirdparty/i.test(b.textContent || '')));
    const permBtn = buttons.find((b) => (pRe ? pRe.test(b.textContent || '') : /逐步确认|先规划后执行|自动编辑|放任模式/i.test(b.textContent || '')));

    const checkTextNotTruncated = (btn, re) => {
      if (!btn) return { found: false };
      const spans = [...btn.querySelectorAll('span')].filter((s) => (re ? re.test(s.textContent || '') : (s.textContent || '').trim().length > 2));
      const target = spans.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)[0] || btn;
      const cs = getComputedStyle(target);
      return {
        found: true,
        text: (target.textContent || '').trim(),
        scrollW: target.scrollWidth,
        clientW: target.clientWidth,
        width: target.getBoundingClientRect().width,
        textOverflow: cs.textOverflow,
        truncated: target.scrollWidth > target.clientWidth + 1.5,
      };
    };

    const clippedOutside = buttons.filter((b) => b.getBoundingClientRect().right > barRect.right + 2).map((b) => (b.textContent || '').trim());

    return {
      ok: true,
      barScrollW: bar.scrollWidth,
      barClientW: bar.clientWidth,
      barOverflow: bar.scrollWidth - bar.clientWidth,
      cardOverflow: card ? (card.scrollWidth - card.clientWidth) : 0,
      modelInfo: checkTextNotTruncated(modelBtn, mRe),
      permInfo: checkTextNotTruncated(permBtn, pRe),
      has1MBadge: Boolean(modelBtn && /1M/i.test(modelBtn.textContent || '')),
      clippedOutside,
    };
  }, { mSrc: expectedModelRe?.source || '', pSrc: expectedPermRe?.source || '' });

  // 1) 1440px 下先配置「含 1M 独立徽章 + 长权限名（先规划后执行）」极长文案组合，遍历全部 4×3 = 12 组合
  const shell = page.getByTestId('home-focus-shell').first();
  const permTrigger = shell.locator('[data-testid="permission-mode-selector"], button').filter({ hasText: /逐步确认|默认|权限|自动|先规划/ }).first();
  await expect(permTrigger, '首页底栏须显示权限模式选择器').toBeVisible({ timeout: 8_000 });
  await permTrigger.click();
  const planOpt = page.locator('[role="menuitem"], [role="option"], [role="dialog"] button, button').filter({ hasText: /先规划后执行/ }).first();
  if (await planOpt.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await planOpt.click();
  } else {
    await page.keyboard.press('Escape');
  }

  // 打开模型卡并开启 1M 上下文徽章
  const modelTrigger = shell.locator('button').filter({ hasText: /claude|sonnet|opus|haiku/i }).first();
  await expect(modelTrigger, '首页底栏须显示模型选择器').toBeVisible({ timeout: 8_000 });
  await modelTrigger.click();
  const hub = page.getByTestId('model-hub-popover').first();
  if (await hub.isVisible({ timeout: 3_000 }).catch(() => false)) {
    const pickerRow = hub.getByTestId('model-picker-row').first();
    if (await pickerRow.isVisible().catch(() => false)) {
      await pickerRow.click();
      const oneM = hub.locator('button, input[type="checkbox"], [role="switch"]').filter({ hasText: /1M/i }).first();
      if (await oneM.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await oneM.click();
      }
    }
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }

  const fontTiers = ['小', '标准', '大', '特大'];
  const densityTiers = ['紧密', '标准', '宽松'];

  for (const dLabel of densityTiers) {
    await switchDensity(page, dLabel);
    for (const fLabel of fontTiers) {
      await switchFontScale(page, fLabel);
      const info = await inspectHomeFooter(/claude-sonnet|sonnet/i, /先规划后执行|逐步确认/);
      expect(info.ok, `1440px ${dLabel}/${fLabel} 须定位首页底栏`).toBe(true);
      expect(info.barOverflow, `1440px ${dLabel}/${fLabel} 底栏严禁横向溢出，实测 ${info.barOverflow}px`).toBeLessThanOrEqual(1);
      expect(info.cardOverflow, `1440px ${dLabel}/${fLabel} 输入卡严禁横向溢出，实测 ${info.cardOverflow}px`).toBeLessThanOrEqual(1);
      expect(info.clippedOutside, `1440px ${dLabel}/${fLabel} 底栏控件不得被挤出右缘`).toEqual([]);
      expect(info.modelInfo.found, `1440px ${dLabel}/${fLabel} 模型名按钮须可见`).toBe(true);
      expect(info.modelInfo.truncated, `1440px ${dLabel}/${fLabel} 常规+1M 组合下模型名不得提前省略截断：${JSON.stringify(info.modelInfo)}`).toBe(false);
      expect(info.permInfo.found, `1440px ${dLabel}/${fLabel} 权限模式按钮须可见`).toBe(true);
      expect(info.permInfo.truncated, `1440px ${dLabel}/${fLabel} 权限模式名不得提前省略截断：${JSON.stringify(info.permInfo)}`).toBe(false);
    }
  }

  // 2) 超长第三方模型名：仅在模型标签自身上限（约 184px）处省略，不挤爆外侧徽章或其他控件，零横向溢出
  if (longProvId) {
    await srv.api('POST', '/api/provider/switch', { id: longProvId });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openNewChatHome(page);
    for (const fLabel of ['标准', '特大']) {
      await switchFontScale(page, fLabel);
      const longInfo = await inspectHomeFooter(/thirdparty-org|very-long-custom/i, /先规划后执行|逐步确认/);
      expect(longInfo.ok).toBe(true);
      expect(longInfo.barOverflow, `超长第三方模型名 ${fLabel} 档底栏严禁横向溢出`).toBeLessThanOrEqual(1);
      expect(longInfo.clippedOutside, `超长第三方模型名 ${fLabel} 档不得挤出其他控件`).toEqual([]);
      if (longInfo.modelInfo.found) {
        expect(longInfo.modelInfo.width, `超长模型名标签宽度须受限于约 184px (<=192px)，实测 ${longInfo.modelInfo.width}px`).toBeLessThanOrEqual(192);
        expect(longInfo.modelInfo.truncated, '超长第三方模型名须在模型标签自身省略截断').toBe(true);
      }
      if (longInfo.permInfo.found) {
        expect(longInfo.permInfo.truncated, '超长模型名不得连带挤爆权限模式文字').toBe(false);
      }
    }
  }

  // 3) 280px 极窄视口下遍历全部四档字号，保持 0 横向溢出
  await page.setViewportSize({ width: 280, height: 800 });
  await page.waitForTimeout(160);
  for (const scaleVal of ['0.9', '1', '1.125', '1.25']) {
    await page.evaluate((s) => {
      localStorage.setItem('cgui-font-scale-schema', 'v2-1x');
      localStorage.setItem('cgui-ui-font-scale', s);
    }, scaleVal);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="home-input"], [data-testid="home-focus-shell"]').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(120);
    const narrowAudit = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const input = document.querySelector('[data-cgui="home-input"]');
      let card = input?.parentElement || null;
      while (card && card.parentElement && card.querySelectorAll('button').length < 2) card = card.parentElement;
      const cardOverflow = card ? (card.scrollWidth - card.clientWidth) : 0;
      return { docOverflow, cardOverflow };
    });
    expect(narrowAudit.docOverflow, `280px 极窄视口 scale=${scaleVal} 页面不得横向溢出，实测 ${narrowAudit.docOverflow}px`).toBeLessThanOrEqual(1);
    expect(narrowAudit.cardOverflow, `280px 极窄视口 scale=${scaleVal} 首页输入卡底栏不得横向溢出，实测 ${narrowAudit.cardOverflow}px`).toBeLessThanOrEqual(1);
  }
});
