// r306-artifacts-scope-resize 前端 WebKit 端到端黑盒验收测试套件（10 条：U-01 ~ U-10，对应契约行为 9–18 及行为 7 UI 侧）
// 严格依据 .devflow/r306-artifacts-scope-resize-接口.md 编写。
// 仅通过公开 UI 交互、data-testid / data-cgui / ARIA 契约与持久化键值观测，绝不导入源码，绝不调用真实 /api/files/reveal。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { createSessionBuilder, writeDiskFile } from './fixtures.mjs';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (err) => {
      errors.push(String((err && err.message) || err));
    });
    await use(page);
    expect(errors, '宿主页不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

function envPaths() {
  const homeDir = process.env.R306_HOME;
  const wsRoot = process.env.R306_WS_ROOT;
  if (!homeDir || !wsRoot) {
    throw new Error('缺少 R306_HOME / R306_WS_ROOT，请通过 run.sh 运行');
  }
  return { homeDir, wsRoot };
}

function uniqueWs(tag) {
  const { wsRoot } = envPaths();
  return path.join(wsRoot, `ui-${tag}-${Date.now().toString(36).slice(-4)}`);
}

async function dismissOverlays(page) {
  for (let round = 0; round < 4; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后', '知道了']) {
      const btn = page.getByRole('button', { name: label }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(120);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openApp(page, { initialStorage = null, resetResizePrefs = true } = {}) {
  // 使用 sessionStorage 一次性标记，确保后续 page.reload() 不会重置待测持久化键值
  await page.addInitScript(({ initPrefs, doReset }) => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      if (!sessionStorage.getItem('__r306_init_done')) {
        sessionStorage.setItem('__r306_init_done', '1');
        if (doReset) {
          localStorage.removeItem('cgui-artifacts-list-width');
          localStorage.removeItem('cgui-artifacts-toc-width');
          localStorage.removeItem('cgui-artifacts-list-height');
          localStorage.removeItem('cgui-right-panel-width');
        }
        if (initPrefs && typeof initPrefs === 'object') {
          for (const [k, v] of Object.entries(initPrefs)) {
            if (v === null) localStorage.removeItem(k);
            else localStorage.setItem(k, String(v));
          }
        }
      }
    } catch {}
  }, { initPrefs: initialStorage, doReset: resetResizePrefs });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏应加载隔离工作区').toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(250);
  await dismissOverlays(page);
}

async function openSeededSession(page, session) {
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: session.wsName }).first();
  await expect(projRow, `工作区树应包含 ${session.wsName}`).toBeVisible({ timeout: 20_000 });
  await projRow.scrollIntoViewIfNeeded();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: session.label }).first();
  await expect(sessRow, `工作区下应列出目标会话 ${session.label}`).toBeVisible({ timeout: 15_000 });
  await sessRow.scrollIntoViewIfNeeded();
  await sessRow.click();
  await page.waitForTimeout(250);
}

async function openArtifactsDrawer(page) {
  const panel = page.getByTestId('artifacts-panel');
  if (!(await panel.isVisible().catch(() => false))) {
    const btn = page.getByTestId('session-artifacts-btn').first();
    await expect(btn, '会话头制品按钮应可见').toBeVisible({ timeout: 15_000 });
    await btn.click();
  }
  await expect(panel, 'Artifacts 抽屉应展开可见').toBeVisible({ timeout: 15_000 });
  return panel;
}

async function selectArtifactByText(page, textOrRe) {
  const list = page.getByTestId('artifact-list');
  await expect(list, '制品列表容器应可见').toBeVisible({ timeout: 15_000 });
  const item = list.locator('[data-testid^="artifact-item-"]').filter({ hasText: textOrRe }).first();
  await expect(item, `制品列表应包含 ${textOrRe}`).toBeVisible({ timeout: 15_000 });
  await item.click();
  await page.waitForTimeout(200);
  return item;
}

async function readCssWidth(locator) {
  return locator.evaluate((el) => Math.round(parseFloat(getComputedStyle(el).width) || el.getBoundingClientRect().width));
}

async function readCssHeight(locator) {
  return locator.evaluate((el) => Math.round(parseFloat(getComputedStyle(el).height) || el.getBoundingClientRect().height));
}

async function readStorage(page, key) {
  return page.evaluate((k) => localStorage.getItem(k), key);
}

async function assertResizerContract(locator, axis, label) {
  await expect(locator, `${label} 应可见`).toBeVisible({ timeout: 10_000 });
  await expect(locator, `${label} 应带 role="separator"`).toHaveAttribute('role', 'separator');
  await expect(locator, `${label} 应带 data-cgui-resizer="${axis}"`).toHaveAttribute('data-cgui-resizer', axis);
}

async function dragResizer(page, locator, dx, dy, { steps = 10, verifyResizingAttr = true } = {}) {
  const box = await locator.boundingBox();
  expect(box, '待拖动分隔条必须具有有效几何区域').toBeTruthy();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx * 0.25, cy + dy * 0.25, { steps: 3 });
  if (verifyResizingAttr) {
    const attrDuring = await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'));
    expect(attrDuring, '拖拽进行期间 <html> 须挂 data-cgui-resizing="1"').toBe('1');
  }
  await page.mouse.move(cx + dx, cy + dy, { steps });
  await page.mouse.up();
  await page.waitForTimeout(160);
  if (verifyResizingAttr) {
    const attrAfter = await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'));
    expect(attrAfter, '松手后 <html> 上的 data-cgui-resizing 必须立即移除').toBeNull();
  }
}

function buildLongMarkdown(title = '系统架构指南') {
  const filler = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段正文内容，提供足够纵向滚动距离以验证目录定位与滚动行为。\n`).join('\n');
  return [
    `# ${title}`,
    '',
    '## 一、总体方案',
    '',
    filler,
    '## 二、模块边界',
    '',
    filler,
    '### 第三节 目标锚点标题',
    '',
    '目标锚点正文内容，用于验证 TOC 点击定位准确。',
    '',
    '#### 3.1 明细清单',
    '',
    filler,
  ].join('\n');
}

// ===========================================================================
// U-01 [行为 9] 顶栏 3 项互斥筛选正确过滤与角标计数一致
// ===========================================================================
test('U-01 [行为 9] 顶栏 3 项互斥筛选（无代码标签）、过滤准确且角标与全部一致', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u01');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U01-FILTER3' });
  const docFile = path.join(b.ws.wsPath, 'docs', 'design.md');
  const jsFile = path.join(b.ws.wsPath, 'src', 'app.js');

  writeDiskFile(docFile, '# Design Spec\n\nBody text.\n');
  writeDiskFile(jsFile, 'export const a = 1;\n');

  b.addUser('R306-U01-FILTER3 产出计划书、新建 Markdown、对话内 HTML/JSX 代码块以及新建 .js 源码');
  b.addPlan('# U01 实施计划\n\n- 阶段 1');
  b.addWrite(docFile, '# Design Spec\n\nBody text.\n');
  b.addWrite(jsFile, 'export const a = 1;\n');
  b.addAssistantText([
    '交互预览示例：',
    '```html',
    '<div id="u01-html">U01_HTML_PREVIEW</div>',
    '```',
    '',
    '```jsx',
    '// U01Card',
    'export default function U01Card() { return <div>U01_JSX_CARD</div>; }',
    '```',
  ].join('\n'));
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);

  // 会话头角标计数应为 4（不含 app.js）
  await expect(page.getByTestId('session-artifacts-btn'), '会话头角标应与已收录核心制品数 4 一致').toContainText('4', { timeout: 15_000 });

  const panel = await openArtifactsDrawer(page);
  const fAll = panel.getByTestId('artifacts-filter-all');
  const fDoc = panel.getByTestId('artifacts-filter-document');
  const fPrev = panel.getByTestId('artifacts-filter-preview');

  await expect(fAll).toBeVisible();
  await expect(fAll).toContainText('全部');
  await expect(fDoc).toBeVisible();
  await expect(fDoc).toContainText('文档与计划');
  await expect(fPrev).toBeVisible();
  await expect(fPrev).toContainText('交互预览');
  await expect(page.getByTestId('artifacts-filter-code'), '顶栏不得再存在 artifacts-filter-code').toHaveCount(0);

  const items = panel.getByTestId('artifact-list').locator('[data-testid^="artifact-item-"]');

  await fAll.click();
  await expect(items, '「全部」应显示 4 条已收录交付物（不含 app.js）').toHaveCount(4, { timeout: 10_000 });
  await expect(panel.getByTestId('artifact-list')).not.toContainText('app.js');
  const allCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')));
  expect(allCats.includes('code'), '「全部」绝不得含 category="code"').toBe(false);

  await fDoc.click();
  await expect(items, '「文档与计划」应仅显示 document 与 plan 共 2 条').toHaveCount(2, { timeout: 10_000 });
  const docCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')).sort());
  expect(docCats).toEqual(['document', 'plan']);

  await fPrev.click();
  await expect(items, '「交互预览」应仅显示 preview 共 2 条').toHaveCount(2, { timeout: 10_000 });
  const prevCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')));
  expect(prevCats.every((c) => c === 'preview')).toBe(true);
});

// ===========================================================================
// U-02 [行为 10] 无代码引导按钮的干净空态（不发 includeCode=1）
// ===========================================================================
test('U-02 [行为 10] 仅改 .js 与 README.md 时呈现干净空态、无代码引导按钮且不发 includeCode=1', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u02');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U02-CLEAN-EMPTY' });
  const jsFile = path.join(b.ws.wsPath, 'src', 'index.js');
  const readmeFile = path.join(b.ws.wsPath, 'README.md');

  writeDiskFile(jsFile, 'export const v = 2;\n');
  writeDiskFile(readmeFile, '# Repo README\n');

  b.addUser('R306-U02-CLEAN-EMPTY 仅修改源码与 README.md');
  b.addWrite(jsFile, 'export const v = 1;\n');
  b.addEdit(jsFile, 'v = 1', 'v = 2');
  b.addWrite(readmeFile, '# Repo README\n');
  b.addAssistantText('仅修改了源码与说明文件。');
  const s = b.flush();

  const artifactUrls = [];
  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('/artifacts')) artifactUrls.push(u);
  });

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  const emptyBox = panel.getByTestId('artifacts-empty');
  await expect(emptyBox, '仅改源码与 README.md 应展示 artifacts-empty').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('artifacts-filter-code')).toHaveCount(0);
  await expect(emptyBox, '空态不得出现查看代码文件引导文案').not.toContainText(/查看\s*\d+\s*个代码文件|代码文件/);
  expect(
    await emptyBox.getByRole('button', { name: /代码/ }).count(),
    '空态不得渲染引导查看代码文件的按钮',
  ).toBe(0);

  await page.waitForTimeout(300);
  expect(
    artifactUrls.some((u) => u.includes('includeCode=1')),
    `前端不得发起带 includeCode=1 的请求: ${JSON.stringify(artifactUrls)}`,
  ).toBe(false);
});

// ===========================================================================
// U-03 [行为 11] ① 宽屏制品列表栏可拖宽/拖窄、保护主查看区 >=340px、持久化与双击复位
// ===========================================================================
test('U-03 [行为 11] 宽屏 artifact-list-resizer 拖宽、主查看区保护、刷新持久化与双击复位', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u03');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U03-LIST-WIDTH' });
  const doc1 = path.join(b.ws.wsPath, 'docs', 'spec-alpha.md');
  const doc2 = path.join(b.ws.wsPath, 'docs', 'spec-beta.md');
  writeDiskFile(doc1, '# Spec Alpha\n\nAlpha content body.\n');
  writeDiskFile(doc2, '# Spec Beta\n\nBeta content body.\n');
  b.addUser('R306-U03-LIST-WIDTH 创建两份文档');
  b.addWrite(doc1, '# Spec Alpha\n\nAlpha content body.\n');
  b.addWrite(doc2, '# Spec Beta\n\nBeta content body.\n');
  b.addAssistantText('完成');
  const s = b.flush();

  await page.setViewportSize({ width: 1760, height: 920 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '760' } });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'spec-alpha.md');

  const shell = page.getByTestId('right-panel-shell');
  expect(await readCssWidth(shell), '宽屏双栏测试抽屉宽应 >= 680px').toBeGreaterThanOrEqual(680);

  const list = panel.getByTestId('artifact-list');
  const resizer = panel.getByTestId('artifact-list-resizer');
  const body = panel.getByTestId('artifact-body-scroll');
  await assertResizerContract(resizer, 'x', 'artifact-list-resizer');

  const initW = await readCssWidth(list);
  expect(initW, '默认列表栏宽应接近 210px').toBeGreaterThanOrEqual(195);
  expect(initW, '默认列表栏宽应接近 210px').toBeLessThanOrEqual(225);

  // 向右拖宽 +90px
  await dragResizer(page, resizer, 90, 0);
  const widenedW = await readCssWidth(list);
  const bodyWAfterWiden = await readCssWidth(body);
  expect(widenedW, '向右拖动应增大列表栏宽度').toBeGreaterThanOrEqual(initW + 65);
  expect(widenedW, '列表栏宽度不得超过上限 380px').toBeLessThanOrEqual(380);
  expect(bodyWAfterWiden, '拖动列表栏时主查看区必须保持 >= 340px').toBeGreaterThanOrEqual(340);

  const savedPref = await readStorage(page, 'cgui-artifacts-list-width');
  expect(Number(savedPref), `持久化键 cgui-artifacts-list-width 应写入约 ${widenedW}`).toBeGreaterThanOrEqual(270);
  expect(Number(savedPref)).toBeLessThanOrEqual(380);

  // 刷新页面重新打开抽屉，应保持持久化宽度
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await openSeededSession(page, s);
  await openArtifactsDrawer(page);
  const persistedW = await readCssWidth(page.getByTestId('artifact-list'));
  expect(Math.abs(persistedW - widenedW), `刷新后列表栏宽应保持 ${widenedW}px，实际 ${persistedW}px`).toBeLessThanOrEqual(4);

  // 双击复位至默认约 210px
  await page.getByTestId('artifact-list-resizer').dblclick();
  await page.waitForTimeout(160);
  expect(await readStorage(page, 'cgui-artifacts-list-width'), '双击后持久化键应恢复为 210').toBe('210');
  const resetW = await readCssWidth(page.getByTestId('artifact-list'));
  expect(Math.abs(resetW - 210), `双击后列表栏界面宽应恢复约 210px，实际 ${resetW}px`).toBeLessThanOrEqual(6);
});

// ===========================================================================
// U-04 [行为 12] ② 常规宽屏（760–840px 停靠态，不点扩大主区）侧栏 TOC 可见、拖拽、持久化、双击复位、收起与跳转
// ===========================================================================
test('U-04 [行为 12] 常规宽屏停靠态侧栏 TOC 出现、拖拽调宽、持久化、双击复位、收起隐藏与点击跳转', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u04');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U04-TOC-RESIZE' });
  const mdPath = path.join(b.ws.wsPath, 'docs', 'architecture-guide.md');
  const md = buildLongMarkdown('常规宽屏侧栏目录文档');
  writeDiskFile(mdPath, md);
  b.addUser('R306-U04-TOC-RESIZE 撰写多级标题长文档');
  b.addWrite(mdPath, md);
  b.addAssistantText('长文档完成');
  const s = b.flush();

  await page.setViewportSize({ width: 1760, height: 920 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '800' } });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'architecture-guide.md');

  // 确认处于常规停靠态（760–840px），未点击扩大主区
  const shell = page.getByTestId('right-panel-shell');
  await expect(shell, '抽屉应处于停靠态 docked，而非 expanded').toHaveAttribute('data-panel-mode', 'docked');
  const shellW = await readCssWidth(shell);
  expect(shellW, '停靠态抽屉宽应在 760–840px 区间').toBeGreaterThanOrEqual(760);
  expect(shellW).toBeLessThanOrEqual(840);
  await expect(page.getByRole('button', { name: /^扩大到主区$/ }).first(), '未进入扩大主区态').toBeVisible();

  // 左侧栏直接呈现 TOC 与 artifact-toc-resizer
  const tocNav = panel.getByTestId('artifact-toc-nav');
  const tocResizer = panel.getByTestId('artifact-toc-resizer');
  const tocToggle = panel.getByTestId('artifact-toc-toggle');
  const bodyScroll = panel.getByTestId('artifact-body-scroll');

  await expect(tocNav, '常规宽屏停靠态应直接呈现侧栏 TOC').toBeVisible({ timeout: 10_000 });
  await assertResizerContract(tocResizer, 'x', 'artifact-toc-resizer');

  const tocBox = await tocNav.boundingBox();
  const bodyBox = await bodyScroll.boundingBox();
  expect(tocBox.x + tocBox.width, '侧栏 TOC 应位于正文区左侧而非顶部').toBeLessThanOrEqual(bodyBox.x + 24);

  const initTocW = await readCssWidth(tocNav);
  expect(Math.abs(initTocW - 188), `默认 TOC 宽应接近 188px，实际 ${initTocW}px`).toBeLessThanOrEqual(14);

  // 向右拖动调宽 +50px（同时正文宽 >= 340px）
  await dragResizer(page, tocResizer, 50, 0);
  const widenedTocW = await readCssWidth(tocNav);
  const bodyWAfter = await readCssWidth(bodyScroll);
  expect(widenedTocW, '向右拖动 TOC 分隔条应增大 TOC 宽度').toBeGreaterThanOrEqual(initTocW + 30);
  expect(bodyWAfter, '调宽 TOC 时正文区必须保持 >= 340px').toBeGreaterThanOrEqual(340);

  const savedToc = await readStorage(page, 'cgui-artifacts-toc-width');
  expect(Number(savedToc), 'cgui-artifacts-toc-width 应持久化为新值').toBeGreaterThanOrEqual(215);
  expect(Number(savedToc)).toBeLessThanOrEqual(320);

  // 刷新后保持 TOC 宽度
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await openSeededSession(page, s);
  await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'architecture-guide.md');
  const persistedTocW = await readCssWidth(page.getByTestId('artifact-toc-nav'));
  expect(Math.abs(persistedTocW - widenedTocW), `刷新后 TOC 宽应保持 ${widenedTocW}px，实际 ${persistedTocW}px`).toBeLessThanOrEqual(4);

  // 双击恢复默认约 188px
  await page.getByTestId('artifact-toc-resizer').dblclick();
  await page.waitForTimeout(160);
  expect(await readStorage(page, 'cgui-artifacts-toc-width'), '双击后 cgui-artifacts-toc-width 应恢复为 188').toBe('188');
  const resetTocW = await readCssWidth(page.getByTestId('artifact-toc-nav'));
  expect(Math.abs(resetTocW - 188), `双击后 TOC 界面宽应恢复约 188px，实际 ${resetTocW}px`).toBeLessThanOrEqual(6);

  // 点击 artifact-toc-toggle 收起后 artifact-toc-resizer 同步隐藏，再点重新显示
  await tocToggle.click();
  await expect(tocNav, '收起目录后 artifact-toc-nav 应隐藏').toBeHidden({ timeout: 5_000 });
  await expect(tocResizer, '收起目录后 artifact-toc-resizer 应同步隐藏').toBeHidden({ timeout: 5_000 });
  await tocToggle.click();
  await expect(tocNav).toBeVisible({ timeout: 5_000 });
  await expect(tocResizer).toBeVisible({ timeout: 5_000 });

  // 点击目录项精准跳转至 H3 且顶栏零位移
  const headerBeforeY = await page.locator('header').first().evaluate((el) => el.getBoundingClientRect().y);
  const targetItem = tocNav.locator('[data-testid^="artifact-toc-item-"]').filter({ hasText: '第三节 目标锚点标题' }).first();
  await expect(targetItem).toBeVisible();
  await targetItem.click();
  await page.waitForTimeout(350);

  const jumpMetrics = await page.evaluate(() => {
    const header = document.querySelector('header');
    const sc = document.querySelector('[data-testid="artifact-body-scroll"]');
    const h3 = [...(sc ? sc.querySelectorAll('h3') : [])].find((el) => (el.textContent || '').includes('第三节 目标锚点标题'));
    const scRect = sc.getBoundingClientRect();
    const h3Rect = h3 ? h3.getBoundingClientRect() : null;
    return {
      headerAfterY: header ? header.getBoundingClientRect().y : 0,
      scrollTop: sc ? sc.scrollTop : 0,
      inView: Boolean(h3Rect && h3Rect.top >= scRect.top - 24 && h3Rect.top <= scRect.bottom - 10),
    };
  });
  expect(Math.abs(jumpMetrics.headerAfterY - headerBeforeY), '点击目录跳转后顶栏不得产生位移').toBeLessThanOrEqual(1);
  expect(jumpMetrics.scrollTop, '正文滚动容器应向下滚动').toBeGreaterThan(80);
  expect(jumpMetrics.inView, '目标 H3 标题应落入正文可视区域').toBe(true);
});

// ===========================================================================
// U-05 [行为 13] ③ 窄屏顶部制品列表上下拖高、保护下方主查看区 >=180px、持久化与双击复位
// ===========================================================================
test('U-05 [行为 13] 窄屏 artifact-list-height-resizer 上下拖高、持久化与双击复位', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u05');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U05-NARROW-HEIGHT' });

  b.addUser('R306-U05-NARROW-HEIGHT 创建 6 份文档验证窄屏列表高度拖拽');
  for (let i = 1; i <= 6; i += 1) {
    const f = path.join(b.ws.wsPath, 'docs', `note-${i}.md`);
    const body = `# Note ${i}\n\nParagraph content for note ${i}.\n`;
    b.addWrite(f, body);
    writeDiskFile(f, body);
  }
  b.addAssistantText('6 份文档已创建');
  const s = b.flush();

  await page.setViewportSize({ width: 1360, height: 860 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '420' } });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'note-1.md');

  const shell = page.getByTestId('right-panel-shell');
  expect(await readCssWidth(shell), '窄屏测试抽屉宽应 < 680px').toBeLessThan(680);

  const list = panel.getByTestId('artifact-list');
  const hResizer = panel.getByTestId('artifact-list-height-resizer');
  const body = panel.getByTestId('artifact-body-scroll');
  await assertResizerContract(hResizer, 'y', 'artifact-list-height-resizer');
  await expect(panel.getByTestId('artifact-list-resizer'), '窄屏上下布局不得渲染竖向 artifact-list-resizer').toHaveCount(0);

  const initH = await readCssHeight(list);
  expect(initH, '默认列表高度应接近 156px').toBeGreaterThanOrEqual(135);
  expect(initH).toBeLessThanOrEqual(175);

  // 向下拖高 +85px
  await dragResizer(page, hResizer, 0, 85);
  const tallerH = await readCssHeight(list);
  const bodyH = await readCssHeight(body);
  expect(tallerH, '向下拖动应增大顶部列表高度').toBeGreaterThanOrEqual(initH + 60);
  expect(tallerH, '顶部列表高度不得超过 360px').toBeLessThanOrEqual(360);
  expect(bodyH, '下方主查看区高度须保持 >= 180px').toBeGreaterThanOrEqual(180);

  const savedH = await readStorage(page, 'cgui-artifacts-list-height');
  expect(Number(savedH), 'cgui-artifacts-list-height 应写入新高度').toBeGreaterThanOrEqual(210);
  expect(Number(savedH)).toBeLessThanOrEqual(360);

  // 刷新后保持该高度
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
  await openSeededSession(page, s);
  await openArtifactsDrawer(page);
  const persistedH = await readCssHeight(page.getByTestId('artifact-list'));
  expect(Math.abs(persistedH - tallerH), `刷新后窄屏列表高应保持 ${tallerH}px，实际 ${persistedH}px`).toBeLessThanOrEqual(4);

  // 双击复位至默认约 156px
  await page.getByTestId('artifact-list-height-resizer').dblclick();
  await page.waitForTimeout(160);
  expect(await readStorage(page, 'cgui-artifacts-list-height'), '双击后 cgui-artifacts-list-height 应恢复为 156').toBe('156');
  const resetH = await readCssHeight(page.getByTestId('artifact-list'));
  expect(Math.abs(resetH - 156), `双击后列表高度应恢复约 156px，实际 ${resetH}px`).toBeLessThanOrEqual(6);
});

// ===========================================================================
// U-06 [行为 14] ④ 浮动覆盖态 data-panel-mode="overlay" 左边缘骑跨拖宽、拉窄切回 docked 与双击复位
// ===========================================================================
test('U-06 [行为 14] 浮动覆盖态 right-panel-resizer 骑跨拖宽、拉窄切回停靠态与双击复位', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u06');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U06-OVERLAY-RESIZE' });
  const doc = path.join(b.ws.wsPath, 'docs', 'overlay-doc.md');
  writeDiskFile(doc, '# Overlay Mode Test\n\nContent.\n');
  b.addUser('R306-U06-OVERLAY-RESIZE 浮动覆盖态测试');
  b.addWrite(doc, '# Overlay Mode Test\n\nContent.\n');
  b.addAssistantText('完成');
  const s = b.flush();

  await page.setViewportSize({ width: 1280, height: 820 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '720' } });
  await openSeededSession(page, s);
  await openArtifactsDrawer(page);

  const shell = page.getByTestId('right-panel-shell');
  // 若当前视口尚未触发 overlay，适度缩窄窗口直到进入 overlay（仍保证有足够空间供后续拉窄回 docked）
  let vpW = 1280;
  for (let i = 0; i < 4; i += 1) {
    const mode = await shell.getAttribute('data-panel-mode');
    if (mode === 'overlay') break;
    vpW -= 80;
    await page.setViewportSize({ width: vpW, height: 820 });
    await page.waitForTimeout(200);
  }
  await expect(shell, '空间不足时 right-panel-shell 应进入 data-panel-mode="overlay"').toHaveAttribute('data-panel-mode', 'overlay');

  const resizer = page.getByTestId('right-panel-resizer');
  await assertResizerContract(resizer, 'x', '浮动覆盖态 right-panel-resizer');

  // 校验热区骑跨浮层左边框内外
  const shellBox = await shell.boundingBox();
  const resizerBox = await resizer.boundingBox();
  expect(resizerBox.x, '分隔条热区左缘应延伸至浮层左边框外侧').toBeLessThan(shellBox.x);
  expect(resizerBox.x + resizerBox.width, '分隔条热区右缘应覆盖浮层左边框内侧').toBeGreaterThan(shellBox.x);
  expect(resizerBox.width, '骑跨热区宽度应至少 6px').toBeGreaterThanOrEqual(6);

  // 向左拖宽 70px（不超出舞台左边界）
  const beforeOverlayW = await readCssWidth(shell);
  await dragResizer(page, resizer, -70, 0);
  const widenedOverlayW = await readCssWidth(shell);
  const widenedBox = await shell.boundingBox();
  expect(widenedOverlayW, '浮动覆盖态向左拖动应实时调宽抽屉').toBeGreaterThanOrEqual(beforeOverlayW + 40);
  expect(widenedBox.x, '浮层左边界不得超出舞台视口').toBeGreaterThanOrEqual(-1);

  // 向右大幅拉窄至 ~300px（为当前视口留足停靠空间），松手后平稳切回 docked
  const targetShrink = Math.max(260, widenedOverlayW - 310);
  await dragResizer(page, resizer, targetShrink, 0);
  await expect(shell, '拉窄至足够停靠空间松手后应平稳切回 data-panel-mode="docked"').toHaveAttribute('data-panel-mode', 'docked', { timeout: 5_000 });

  // 双击 right-panel-resizer 恢复默认约 360px
  await resizer.dblclick();
  await page.waitForTimeout(160);
  expect(await readStorage(page, 'cgui-right-panel-width'), '双击后 cgui-right-panel-width 应恢复为 360').toBe('360');
  const resetW = await readCssWidth(shell);
  expect(Math.abs(resetW - 360), `双击后外框宽度应恢复约 360px，实际 ${resetW}px`).toBeLessThanOrEqual(6);
});

// ===========================================================================
// U-07 [行为 15] 拖拽期防 iframe 吞指针（交互式 HTML 与 React/JSX 沙箱）
// ===========================================================================
test('U-07 [行为 15] HTML 与 React/JSX 沙箱 iframe 下拖拽三处分隔条不吞指针、不粘滞卡死', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u07');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U07-IFRAME-DRAG' });

  b.addUser('R306-U07-IFRAME-DRAG 生成交互式 HTML 与 React/JSX 沙箱预览');
  b.addAssistantText([
    '```html',
    '<!doctype html><html><body style="margin:0;height:100vh;background:#f8fafc">',
    '<div id="html-box" style="width:100%;height:100%">INTERACTIVE_HTML_SANDBOX</div>',
    '</body></html>',
    '```',
    '',
    '```jsx',
    '// InteractiveJsxBox',
    'import { useState } from "react";',
    'export default function InteractiveJsxBox() {',
    '  const [n, setN] = useState(0);',
    '  return <div data-testid="u07-jsx" style={{ width: "100%", height: "100vh" }} onClick={() => setN(n + 1)}>JSX_SANDBOX_{n}</div>;',
    '}',
    '```',
  ].join('\n'));
  const s = b.flush();

  await page.setViewportSize({ width: 1760, height: 920 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '760' } });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  // 1) JSX 沙箱下拖动 artifact-list-resizer，指针直接横扫进入 iframe 中心并松手
  await selectArtifactByText(page, /InteractiveJsxBox/);
  const jsxFrame = panel.getByTestId('jsx-sandbox-frame');
  await expect(jsxFrame, 'JSX 沙箱 iframe 应可见').toBeVisible({ timeout: 15_000 });

  const list = panel.getByTestId('artifact-list');
  const listResizer = panel.getByTestId('artifact-list-resizer');
  await expect(listResizer, '宽屏应显示 artifact-list-resizer').toBeVisible({ timeout: 10_000 });
  const listBefore = await readCssWidth(list);
  const frameBox1 = await jsxFrame.boundingBox();
  const rBox1 = await listResizer.boundingBox();

  await page.mouse.move(rBox1.x + rBox1.width / 2, rBox1.y + rBox1.height / 2);
  await page.mouse.down();
  // 快速扫过 iframe 中心再回到 +95px 位置松手
  await page.mouse.move(frameBox1.x + frameBox1.width * 0.6, frameBox1.y + frameBox1.height * 0.5, { steps: 6 });
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBe('1');
  await page.mouse.move(rBox1.x + rBox1.width / 2 + 95, frameBox1.y + frameBox1.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBeNull();

  const listAfter = await readCssWidth(list);
  expect(listAfter, '扫过 JSX iframe 后列表栏应正常增宽').toBeGreaterThanOrEqual(listBefore + 65);
  // 松手后继续移动鼠标，确认无粘滞跟随
  await page.mouse.move(rBox1.x + 250, rBox1.y + 200, { steps: 4 });
  await page.waitForTimeout(120);
  expect(Math.abs((await readCssWidth(list)) - listAfter), '松手后再移鼠标列表宽不得粘滞变动').toBeLessThanOrEqual(2);

  // 2) HTML 沙箱下拖动 right-panel-resizer 向右扫过 iframe（缩窄进入窄屏）
  await selectArtifactByText(page, /html|INTERACTIVE_HTML/i);
  const htmlFrame = panel.locator('iframe').first();
  await expect(htmlFrame, 'HTML 预览 iframe 应可见').toBeVisible({ timeout: 10_000 });

  const shell = page.getByTestId('right-panel-shell');
  const outerResizer = page.getByTestId('right-panel-resizer');
  const shellBefore = await readCssWidth(shell);
  const rBox2 = await outerResizer.boundingBox();
  const frameBox2 = await htmlFrame.boundingBox();

  await page.mouse.move(rBox2.x + rBox2.width / 2, rBox2.y + rBox2.height / 2);
  await page.mouse.down();
  await page.mouse.move(frameBox2.x + frameBox2.width * 0.5, frameBox2.y + frameBox2.height * 0.5, { steps: 8 });
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBe('1');
  await page.mouse.move(rBox2.x + rBox2.width / 2 + 280, frameBox2.y + frameBox2.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(160);
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBeNull();

  const shellAfter = await readCssWidth(shell);
  expect(shellAfter, '扫过 HTML iframe 后外框应正常缩窄').toBeLessThanOrEqual(shellBefore - 180);
  await page.mouse.move(rBox2.x - 100, rBox2.y + 150, { steps: 4 });
  await page.waitForTimeout(120);
  expect(Math.abs((await readCssWidth(shell)) - shellAfter), '外框松手后不得粘滞变动').toBeLessThanOrEqual(2);

  // 3) 此时已处于窄屏（<680px），拖动 artifact-list-height-resizer 向下直接扫过 iframe 中心
  const hResizer = panel.getByTestId('artifact-list-height-resizer');
  await expect(hResizer).toBeVisible({ timeout: 5_000 });
  const hBefore = await readCssHeight(list);
  const rBox3 = await hResizer.boundingBox();
  const frameBox3 = await htmlFrame.boundingBox();

  await page.mouse.move(rBox3.x + rBox3.width / 2, rBox3.y + rBox3.height / 2);
  await page.mouse.down();
  await page.mouse.move(frameBox3.x + frameBox3.width * 0.5, frameBox3.y + frameBox3.height * 0.6, { steps: 6 });
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBe('1');
  await page.mouse.move(rBox3.x + rBox3.width / 2, rBox3.y + rBox3.height / 2 + 90, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => document.documentElement.getAttribute('data-cgui-resizing'))).toBeNull();

  const hAfter = await readCssHeight(list);
  expect(hAfter, '窄屏扫过 iframe 后列表高应正常增高').toBeGreaterThanOrEqual(hBefore + 60);
  await page.mouse.move(rBox3.x + 20, rBox3.y + 300, { steps: 4 });
  await page.waitForTimeout(120);
  expect(Math.abs((await readCssHeight(list)) - hAfter), '窄屏列表高松手后不得粘滞变动').toBeLessThanOrEqual(2);
});

// ===========================================================================
// U-08 [行为 16] 跨 --ui-zoom（1.25 与 1.45）拖拽 100 物理像素 1:1 折算（误差 <= 4px）
// ===========================================================================
test('U-08 [行为 16] --ui-zoom=1.25 与 1.45 下拖拽 100 物理像素精确折算为 100/zoom 逻辑像素', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u08');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U08-ZOOM-DRAG' });
  const doc = path.join(b.ws.wsPath, 'docs', 'zoom-doc.md');
  writeDiskFile(doc, '# Zoom Drag Verification\n\nBody.\n');
  b.addUser('R306-U08-ZOOM-DRAG 缩放拖拽测试');
  b.addWrite(doc, '# Zoom Drag Verification\n\nBody.\n');
  b.addAssistantText('完成');
  const s = b.flush();

  // 使用大视口并收起左侧栏，确保 1.45 倍缩放下逻辑空间充裕不触发夹紧
  await page.setViewportSize({ width: 1800, height: 1080 });
  await openApp(page, {
    initialStorage: {
      'cgui-right-panel-width': '740',
      'cgui-artifacts-list-width': '200',
      'cgui-artifacts-list-height': '140',
    },
  });
  await openSeededSession(page, s);
  const sidebarToggle = page.locator('header').first().getByRole('button', { name: /左侧栏|侧栏|边栏/ }).first();
  if (await sidebarToggle.isVisible().catch(() => false)) {
    await sidebarToggle.click();
    await page.waitForTimeout(180);
  }
  const panel = await openArtifactsDrawer(page);

  const zooms = [1.25, 1.45];
  for (let idx = 0; idx < zooms.length; idx += 1) {
    const zoom = zooms[idx];
    const expectedDelta = 100 / zoom;

    // 1) 宽屏：重置到安全中间值后，在指定 zoom 下拖动 artifact-list-resizer 向右 100 物理像素
    await page.evaluate((z) => {
      document.documentElement.style.setProperty('--ui-zoom', String(z));
    }, zoom);
    await page.waitForTimeout(180);

    // 保证外框在宽屏安全宽（先在未受限状态下测量）
    const listResizer = panel.getByTestId('artifact-list-resizer');
    await expect(listResizer, `--ui-zoom=${zoom} 下应处于宽屏显示 artifact-list-resizer`).toBeVisible({ timeout: 8_000 });
    await listResizer.dblclick(); // 复位到 210（离 380 上限很远）
    await page.waitForTimeout(140);

    const listBefore = await readCssWidth(panel.getByTestId('artifact-list'));
    await dragResizer(page, listResizer, 100, 0);
    const listAfter = await readCssWidth(panel.getByTestId('artifact-list'));
    const listPref = Number(await readStorage(page, 'cgui-artifacts-list-width'));
    const listDeltaCss = listAfter - listBefore;
    const listDeltaPref = listPref - 210;

    expect(
      Math.abs(listDeltaCss - expectedDelta),
      `zoom=${zoom} list-resizer 100px 物理拖动，CSS 逻辑增量应约 ${expectedDelta.toFixed(1)}px，实际 ${listDeltaCss}px`,
    ).toBeLessThanOrEqual(4);
    expect(
      Math.abs(listDeltaPref - expectedDelta),
      `zoom=${zoom} list-resizer 持久化增量应约 ${expectedDelta.toFixed(1)}px，实际 ${listDeltaPref}px`,
    ).toBeLessThanOrEqual(4);

    // 2) 外框分隔条：先双击复位到 360px（进入窄屏，离 840 上限很远），向左拖动 100 物理像素
    const outerResizer = page.getByTestId('right-panel-resizer');
    await outerResizer.dblclick();
    await page.waitForTimeout(160);
    const shell = page.getByTestId('right-panel-shell');
    const outerBefore = await readCssWidth(shell);
    await dragResizer(page, outerResizer, -100, 0);
    const outerAfter = await readCssWidth(shell);
    const outerDelta = outerAfter - outerBefore;
    expect(
      Math.abs(outerDelta - expectedDelta),
      `zoom=${zoom} right-panel-resizer 100px 物理拖动，逻辑增量应约 ${expectedDelta.toFixed(1)}px，实际 ${outerDelta}px`,
    ).toBeLessThanOrEqual(4);

    // 3) 窄屏高度分隔条（当前外框约 429-440px < 680px）：双击复位到 156px，向下拖动 100 物理像素
    const hResizer = panel.getByTestId('artifact-list-height-resizer');
    await expect(hResizer, `--ui-zoom=${zoom} 窄屏应显示 artifact-list-height-resizer`).toBeVisible({ timeout: 5_000 });
    await hResizer.dblclick();
    await page.waitForTimeout(140);
    const hBefore = await readCssHeight(panel.getByTestId('artifact-list'));
    await dragResizer(page, hResizer, 0, 100);
    const hAfter = await readCssHeight(panel.getByTestId('artifact-list'));
    const hDelta = hAfter - hBefore;
    expect(
      Math.abs(hDelta - expectedDelta),
      `zoom=${zoom} list-height-resizer 100px 物理拖动，逻辑增量应约 ${expectedDelta.toFixed(1)}px，实际 ${hDelta}px`,
    ).toBeLessThanOrEqual(4);

    if (idx < zooms.length - 1) {
      // 恢复侧栏可见与外框至 740px 供下一轮 zoom 迭代
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--ui-zoom', '1');
        localStorage.setItem('cgui-right-panel-width', '740');
        localStorage.removeItem('cgui-sidebar-collapsed');
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 20_000 });
      await openSeededSession(page, s);
      const st = page.locator('header').first().getByRole('button', { name: /左侧栏|侧栏|边栏/ }).first();
      if (await st.isVisible().catch(() => false)) {
        const expanded = await page.locator('[data-cgui="project-row"]').first().isVisible().catch(() => false);
        if (expanded) {
          await st.click();
          await page.waitForTimeout(150);
        }
      }
      await openArtifactsDrawer(page);
    }
  }
});

// ===========================================================================
// U-09 [行为 17] 实时动态夹紧、跨 680px 切轴零残留、扩大态还原动态夹紧与零位移单击不覆写偏好
// ===========================================================================
test('U-09 [行为 17] 拖拽实时动态夹紧、跨 680px 切轴零残留、扩大态还原夹紧与零位移单击不覆写偏好', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u09');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U09-CLAMP-AXIS' });
  const mdPath = path.join(b.ws.wsPath, 'docs', 'clamp-guide.md');
  const doc2 = path.join(b.ws.wsPath, 'docs', 'extra-note.md');
  const md = buildLongMarkdown('动态夹紧与切轴测试文档');
  writeDiskFile(mdPath, md);
  writeDiskFile(doc2, '# Extra Note\n');
  b.addUser('R306-U09-CLAMP-AXIS 创建长文档与附加文档');
  b.addWrite(mdPath, md);
  b.addWrite(doc2, '# Extra Note\n');
  b.addAssistantText('完成');
  const s = b.flush();

  await page.setViewportSize({ width: 1760, height: 920 });
  await openApp(page, { initialStorage: { 'cgui-right-panel-width': '800' } });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'clamp-guide.md');

  const shell = page.getByTestId('right-panel-shell');
  await expect(shell, '初始 800px 抽屉应处于停靠态 docked').toHaveAttribute('data-panel-mode', 'docked');
  const outerResizer = page.getByTestId('right-panel-resizer');
  const list = panel.getByTestId('artifact-list');
  const body = panel.getByTestId('artifact-body-scroll');

  const checkNoOverflow = async (stage) => {
    const ov = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="artifacts-panel"]');
      const bEl = document.querySelector('[data-testid="artifact-body-scroll"]');
      return {
        panelOver: p ? p.scrollWidth - p.clientWidth : 0,
        bodyOver: bEl ? bEl.scrollWidth - bEl.clientWidth : 0,
      };
    });
    expect(ov.panelOver, `${stage}: artifacts-panel 不得横向溢出 (overflow=${ov.panelOver}px)`).toBeLessThanOrEqual(2);
    expect(ov.bodyOver, `${stage}: 正文区不得横向溢出 (overflow=${ov.bodyOver}px)`).toBeLessThanOrEqual(2);
  };

  // ---- 子场景 A：未松手实时拖窄外框（跌破侧栏 TOC 阈值 + 跨 680px 来回切轴零残留） ----
  await expect(panel.getByTestId('artifact-toc-resizer'), '初始 800px 应显示侧栏 TOC 分隔条').toBeVisible({ timeout: 8_000 });
  const rBox = await outerResizer.boundingBox();
  const rx = rBox.x + rBox.width / 2;
  const ry = rBox.y + rBox.height / 2;

  await page.mouse.move(rx, ry);
  await page.mouse.down();

  // 1) 未松手向右拖 +115px（抽屉约 685px，跌破侧栏 TOC 阈值 707px 但仍 >=680px）
  await page.mouse.move(rx + 115, ry, { steps: 8 });
  await page.waitForTimeout(80);
  await checkNoOverflow('未松手跌破 TOC 阈值');
  await expect(panel.getByTestId('artifact-toc-resizer'), '跌破侧栏 TOC 阈值时应实时退回顶部目录，隐藏侧栏 TOC 分隔条').toHaveCount(0);

  // 2) 继续未松手向右跨 680px 进入窄屏（约 520px）
  await page.mouse.move(rx + 280, ry, { steps: 10 });
  await page.waitForTimeout(80);
  await checkNoOverflow('跨 680px 进入窄屏');
  await expect(panel.getByTestId('artifact-list-height-resizer'), '跨过 680px 窄屏应切换为横向高度分隔条').toBeVisible();
  const narrowListBox = await list.boundingBox();
  const narrowPanelBox = await panel.boundingBox();
  expect(
    narrowPanelBox.width - narrowListBox.width,
    `窄屏切轴后 artifact-list 应横向铺满抽屉，不得残留宽屏宽度 (panel=${narrowPanelBox.width}, list=${narrowListBox.width})`,
  ).toBeLessThanOrEqual(32);

  // 3) 连续来回跨 680px 切换两次后停在宽屏 ~720px 松手
  await page.mouse.move(rx + 40, ry, { steps: 8 });
  await page.mouse.move(rx + 260, ry, { steps: 8 });
  await page.mouse.move(rx + 80, ry, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(180);

  await checkNoOverflow('反复切轴回宽屏');
  await expect(panel.getByTestId('artifact-list-resizer'), '回到宽屏应恢复竖向列表分隔条').toBeVisible();
  const wideListBox = await list.boundingBox();
  expect(wideListBox.height, `切回宽屏后 artifact-list 不得残留窄屏高度限制，实际高度 ${wideListBox.height}`).toBeGreaterThanOrEqual(380);

  // ---- 子场景 B：扩大态拉满列表与 TOC -> 还原侧栏自动夹紧 + 零位移单击不覆写偏好 + 平滑起拖不突跳 ----
  const expandBtn = page.getByRole('button', { name: /^扩大到主区$/ }).first();
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  await expect(shell, '进入扩大态应标 data-panel-mode="expanded"').toHaveAttribute('data-panel-mode', 'expanded');
  await expect(page.getByTestId('right-panel-resizer'), '扩大态不得渲染 right-panel-resizer').toHaveCount(0);

  // 扩大态拉宽列表栏与 TOC 接近上限
  await dragResizer(page, panel.getByTestId('artifact-list-resizer'), 220, 0);
  if (!(await panel.getByTestId('artifact-toc-resizer').isVisible().catch(() => false))) {
    await panel.getByTestId('artifact-toc-toggle').click();
  }
  await expect(panel.getByTestId('artifact-toc-resizer')).toBeVisible({ timeout: 5_000 });
  await dragResizer(page, panel.getByTestId('artifact-toc-resizer'), 160, 0);

  const savedListPref = await readStorage(page, 'cgui-artifacts-list-width');
  const savedTocPref = await readStorage(page, 'cgui-artifacts-toc-width');
  expect(Number(savedListPref), `扩大态拉满后列表偏好应接近上限，实际 ${savedListPref}`).toBeGreaterThanOrEqual(340);
  expect(Number(savedTocPref), `扩大态拉满后 TOC 偏好应接近上限，实际 ${savedTocPref}`).toBeGreaterThanOrEqual(260);

  // 点击「还原侧栏」回到停靠态（~720px），验证立即动态夹紧零溢出
  await page.getByRole('button', { name: /^还原侧栏$/ }).first().click();
  await expect(shell).toHaveAttribute('data-panel-mode', 'docked', { timeout: 5_000 });
  await page.waitForTimeout(180);
  await checkNoOverflow('扩大态还原停靠态');
  expect(await readCssWidth(body), '扩大态还原后正文区须受保护不被挤扁').toBeGreaterThanOrEqual(300);

  // 零位移单击 artifact-list-resizer 不得覆写已有持久化偏好
  const listResizerRestored = panel.getByTestId('artifact-list-resizer');
  const lrBox = await listResizerRestored.boundingBox();
  await page.mouse.move(lrBox.x + lrBox.width / 2, lrBox.y + lrBox.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(150);
  expect(
    await readStorage(page, 'cgui-artifacts-list-width'),
    '零位移单击分隔条绝不得覆写已有持久化偏好',
  ).toBe(savedListPref);

  // 再次向左拖动 36px，必须从当前实际渲染宽度平滑起拖而非从 savedListPref 突跳
  const actualBeforeDrag = await readCssWidth(list);
  await dragResizer(page, listResizerRestored, -36, 0);
  const actualAfterDrag = await readCssWidth(list);
  const actualShrink = actualBeforeDrag - actualAfterDrag;
  expect(
    actualShrink,
    `从夹紧态向左拖动 36px 应从实际渲染宽 ${actualBeforeDrag}px 平滑收缩，实得 ${actualAfterDrag}px (差 ${actualShrink}px)`,
  ).toBeGreaterThanOrEqual(20);
  expect(actualShrink).toBeLessThanOrEqual(52);
});

// ===========================================================================
// U-10 [行为 7 UI + 行为 18] 盘面计划文件隐藏 open-files 且导出纯文件名不撞原路径 + 单代码块停靠跨跳与外框回归
// ===========================================================================
test('U-10 [行为 7 UI / 行为 18] 盘面计划文件安全动作栏与导出 + 单代码块停靠跨跳与外框宽度记忆回归', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u10');
  const plansDir = path.join(homeDir, '.claude', 'plans');
  const planFile = path.join(plansDir, 'r306-ui-plan.md');
  const planOrigText = '# UI 盘面计划书\n\nUI_PLAN_ORIGINAL_CONTENT\n';
  writeDiskFile(planFile, planOrigText);
  const planStatBefore = fs.statSync(planFile);

  const extHtml = path.join(wsPath, 'external-only.html');
  const extraJs = path.join(wsPath, 'src', 'extra.js');
  writeDiskFile(extHtml, '<!doctype html><html><body><h1>EXTERNAL_HTML_NOT_IN_SESSION</h1></body></html>');
  writeDiskFile(extraJs, 'export const plainCode = 42;\n');

  const b = createSessionBuilder({ homeDir, wsPath, label: 'R306-U10-PLAN-AND-DOCK' });
  b.addUser('R306-U10-PLAN-AND-DOCK 写入 ~/.claude/plans/r306-ui-plan.md 并输出可停靠 HTML 代码块');
  b.addWrite(planFile, planOrigText);
  b.addAssistantText([
    '可停靠交互预览：',
    '```html',
    '<!doctype html><html><body><div id="u10-dock-card">U10_DOCK_HTML_CARD</div></body></html>',
    '```',
  ].join('\n'));
  const s = b.flush();

  const exportRequests = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/artifacts/export') && req.method() === 'POST') {
      exportRequests.push(req.postData() || '');
    }
  });

  await page.setViewportSize({ width: 1360, height: 860 });
  await openApp(page);
  await openSeededSession(page, s);

  // ---- 部分 1（行为 7 UI 侧）：盘面计划文件隐藏 artifact-action-open-files，导出仅用纯文件名且不覆写原计划 ----
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'r306-ui-plan.md');
  await expect(panel.getByTestId('artifact-body-scroll')).toContainText('UI_PLAN_ORIGINAL_CONTENT', { timeout: 10_000 });

  await expect(panel.getByTestId('artifact-action-open-files'), '盘面计划文件必须隐藏 artifact-action-open-files').toHaveCount(0);
  await expect(panel.getByTestId('artifact-action-export'), '盘面计划文件应保留导出按钮').toBeVisible();

  await page.evaluate(() => {
    window.__r306Downloads = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function patchedClick(...args) {
      if (this.hasAttribute('download')) {
        window.__r306Downloads.push({ download: this.getAttribute('download') || '', href: this.getAttribute('href') || '' });
      }
      return origClick.apply(this, args);
    };
  });

  const dlPromise = page.waitForEvent('download', { timeout: 4_000 }).catch(() => null);
  await panel.getByTestId('artifact-action-export').click();
  const dl = await dlPromise;
  const anchorDls = await page.evaluate(() => window.__r306Downloads || []);

  expect(Boolean(dl) || anchorDls.length > 0 || exportRequests.length > 0, '点击导出应触发下载或导出请求').toBe(true);
  if (dl) {
    const fname = dl.suggestedFilename();
    expect(fname).toContain('r306-ui-plan');
    expect(fname.includes('/') || fname.includes('\\') || fname.includes('.claude'), `导出文件名必须为纯文件名: ${fname}`).toBe(false);
  } else if (anchorDls.length > 0) {
    const fname = anchorDls[0].download;
    expect(fname).toContain('r306-ui-plan');
    expect(fname.includes('/') || fname.includes('\\') || fname.includes('.claude'), `导出文件名必须为纯文件名: ${fname}`).toBe(false);
  }
  for (const bodyStr of exportRequests) {
    expect(bodyStr.includes('.claude/plans'), `导出请求绝不得指向 ~/.claude/plans 原路径: ${bodyStr}`).toBe(false);
  }
  expect(fs.readFileSync(planFile, 'utf8'), '原计划文件内容必须零变更').toBe(planOrigText);
  expect(fs.statSync(planFile).mtimeMs, '原计划文件不得被覆写').toBe(planStatBefore.mtimeMs);

  // ---- 部分 2（行为 18）：单代码块停靠跨跳、未收录文件隐藏跨跳与右侧功能面板外框宽度记忆回归 ----
  // 先关抽屉再从消息流打开单代码块停靠
  await page.getByTestId('session-artifacts-btn').first().click();
  await expect(panel).toBeHidden({ timeout: 5_000 });

  const dockTrigger = page.locator('[data-cgui="message-list"] button').filter({ hasText: /停靠|右侧预览|分栏预览/ }).first()
    .or(page.locator('[data-cgui="message-list"] button[title*="停靠"], [data-cgui="message-list"] button[aria-label*="停靠"]').first());
  await expect(dockTrigger, '消息流 HTML 代码块应提供停靠按钮').toBeVisible({ timeout: 15_000 });
  await dockTrigger.click();

  const dock = page.locator('[data-cgui="artifact-dock"]');
  await expect(dock, '点击停靠后应打开 artifact-dock').toBeVisible({ timeout: 10_000 });

  const openDrawerBtn = page.getByTestId('artifact-dock-open-drawer');
  await expect(openDrawerBtn, '本会话可预览代码块在停靠面板中应显示 artifact-dock-open-drawer').toBeVisible({ timeout: 8_000 });
  await openDrawerBtn.click();
  await expect(dock, '点击跨跳后停靠面板应自动关闭').toHaveCount(0, { timeout: 8_000 });
  await expect(panel, '点击跨跳后应精准打开 artifacts-panel').toBeVisible({ timeout: 10_000 });

  // 文件面板打开未收录的 external-only.html 并停靠 -> 隐藏 artifact-dock-open-drawer
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  const extRow = page.getByText('external-only.html').first();
  await expect(extRow, '文件面板应列出工作区 external-only.html').toBeVisible({ timeout: 10_000 });
  await extRow.click();

  const fileDockBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /停靠/ }).first();
  await expect(fileDockBtn, '文件面板打开 HTML 文件应提供停靠按钮').toBeVisible({ timeout: 8_000 });
  await fileDockBtn.click();
  await expect(dock).toBeVisible({ timeout: 8_000 });
  await expect(page.getByTestId('artifact-dock-open-drawer'), '未收录文件在停靠面板中必须隐藏 artifact-dock-open-drawer').toHaveCount(0);

  // 先关闭处于 overlay 浮层的文件面板，避免其遮挡主舞台顶栏右侧的 session-artifacts-btn
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  await expect(page.getByTestId('right-panel-shell')).toBeHidden({ timeout: 5_000 });

  // 切回抽屉（关闭停靠），通过 right-panel-resizer 调整宽度并验证切至「用量」面板统一记忆且主区宽度受保护
  await openArtifactsDrawer(page);
  await expect(dock).toHaveCount(0, { timeout: 8_000 });

  const shell = page.getByTestId('right-panel-shell');
  const outerResizer = page.getByTestId('right-panel-resizer');
  await assertResizerContract(outerResizer, 'x', 'right-panel-resizer');
  const wBefore = await readCssWidth(shell);
  await dragResizer(page, outerResizer, -120, 0);
  const wAfter = await readCssWidth(shell);
  expect(wAfter, '向左拖动外框分隔条应加宽右侧面板').toBeGreaterThanOrEqual(wBefore + 80);

  await page.locator('aside').getByRole('button', { name: '用量', exact: true }).first().click();
  await page.waitForTimeout(180);
  const usageW = await readCssWidth(shell);
  expect(Math.abs(usageW - wAfter), `切换至其他右侧功能面板应共享外框宽度记忆 (${wAfter}px vs ${usageW}px)`).toBeLessThanOrEqual(3);

  const paneBox = await page.locator('[data-testid="pane"]').first().boundingBox();
  expect(paneBox.width, '右侧面板调宽后主对话区最小宽度保护零回归').toBeGreaterThanOrEqual(320);
});
