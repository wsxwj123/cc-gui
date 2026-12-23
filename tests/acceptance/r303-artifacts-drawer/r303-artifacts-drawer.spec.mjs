// r303-artifacts-drawer 前端 WebKit 端到端黑盒验收测试套件（14 条：U-01 ~ U-14）
// 严格依据 .devflow/r303-artifacts-drawer-BRIEF.md 与 .devflow/r303-artifacts-drawer-INTERFACE.md 编写。
// 仅通过公开 UI 交互、data-testid / data-cgui 契约锚点、ARIA 角色及外部网络边界观测，绝不导入内部模块。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { createSessionBuilder, writeDiskFile } from './fixtures.mjs';

const pageErrorGuards = new WeakMap();

const test = base.extend({
  page: async ({ page }, use) => {
    const guard = { errors: [], ignoreOneSandboxProbeError: false };
    pageErrorGuards.set(page, guard);
    page.on('pageerror', (err) => {
      const msg = String((err && err.message) || err);
      const errText = `${err?.name || ''} ${msg}`;
      if (guard.ignoreOneSandboxProbeError && /Blocked a frame.*from accessing a frame at "null".*sandboxed/i.test(errText)) {
        guard.ignoreOneSandboxProbeError = false;
        return;
      }
      guard.errors.push(msg);
    });
    await use(page);
    expect(guard.errors, '宿主页不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

function envPaths() {
  const homeDir = process.env.R303_HOME;
  const wsRoot = process.env.R303_WS_ROOT;
  const fakeCtlDir = process.env.R303_FAKE_CTL_DIR;
  if (!homeDir || !wsRoot) {
    throw new Error('缺少 R303_HOME / R303_WS_ROOT，请通过 run.sh 运行');
  }
  return { homeDir, wsRoot, fakeCtlDir };
}

function uniqueWs(tag) {
  const { wsRoot } = envPaths();
  return path.join(wsRoot, `ui-${tag}-${Date.now().toString(36).slice(-4)}`);
}

function startProbeServer(customResponder = null) {
  const hits = [];
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      hits.push({
        method: req.method,
        url: req.url,
        host: req.headers.host || '',
        origin: req.headers.origin || '',
        ts: Date.now(),
      });
      if (customResponder) {
        customResponder(req, res);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'access-control-allow-origin': '*',
      });
      res.end('<html><body>PROBE_HIT</body></html>');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        baseURL: `http://127.0.0.1:${addr.port}`,
        hits,
        reset: () => { hits.length = 0; },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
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

async function openApp(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch {}
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏应加载隔离工作区').toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(250);
  await dismissOverlays(page);
}

async function openSeededSession(page, session, paneIndex = null) {
  if (paneIndex !== null) {
    const pane = page.locator('[data-testid="pane"]').nth(paneIndex);
    const box = await pane.boundingBox();
    expect(box, `第 ${paneIndex + 1} 屏应可见`).toBeTruthy();
    await page.mouse.click(box.x + box.width / 2, box.y + Math.min(110, box.height * 0.35));
    await page.waitForTimeout(200);
  }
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

async function selectSplitCount(page, n) {
  const trigger = page.locator('[data-testid="pane-count"]').first();
  await expect(trigger, '顶栏分屏按钮应可见').toBeVisible({ timeout: 10_000 });
  await trigger.click();
  const opt = page.locator(`[data-testid="pane-count-${n}"]`).first();
  await expect(opt, `分屏选项 ${n} 应可见`).toBeVisible({ timeout: 5_000 });
  await opt.click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(n, { timeout: 10_000 });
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
  return item;
}

function composerInput(scope) {
  return scope
    .locator('textarea[data-cgui="composer-input"], textarea[data-cgui="home-input"], [data-cgui="composer"] textarea')
    .or(scope.getByPlaceholder(/输入消息|开始一个新会话|向 Claude|发消息/))
    .last();
}

// ===========================================================================
// U-01 [B-08(a), B-03(UI)] 抽屉三入口、皮肤锚点、无 Emoji 约束、空态与 4 选 1 互斥筛选
// ===========================================================================
test('U-01 [B-08(a)/B-03] 抽屉入口、皮肤锚点、无 Emoji、空态与 4 选 1 互斥筛选', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u01');

  const bEmpty = createSessionBuilder({ homeDir, wsPath, label: 'R303-U01-EMPTY' });
  bEmpty.addUser('R303-U01-EMPTY 仅纯文本问答');
  bEmpty.addAssistantText('这段回复没有产生任何文档、计划书或可预览代码块。');
  const sEmpty = bEmpty.flush();

  const bFull = createSessionBuilder({ homeDir, wsPath, label: 'R303-U01-FULL' });
  const docPath = path.join(bFull.ws.wsPath, 'docs', 'design.md');
  const codeA = path.join(bFull.ws.wsPath, 'src', 'a.js');
  const codeB = path.join(bFull.ws.wsPath, 'src', 'b.js');
  writeDiskFile(docPath, '# Design Spec\n\nBody\n');
  writeDiskFile(codeA, 'export const a = 1;\n');
  writeDiskFile(codeB, 'export const b = 2;\n');

  bFull.addUser('R303-U01-FULL 产出四类制品');
  bFull.addPlan('# U01 实施计划\n\n- 第一步');
  bFull.addWrite(docPath, '# Design Spec\n\nBody\n');
  bFull.addWrite(codeA, 'export const a = 1;\n');
  bFull.addWrite(codeB, 'export const b = 2;\n');
  bFull.addAssistantText([
    '交互组件与流程图：',
    '```jsx',
    'export default function BadgeCard() { return <div>U01_JSX_CARD</div>; }',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
  ].join('\n'));
  const sFull = bFull.flush();

  await openApp(page);

  // 1) 空态校验
  await openSeededSession(page, sEmpty);
  const panel = await openArtifactsDrawer(page);
  await expect(panel).toHaveAttribute('data-cgui', 'artifacts-drawer');
  await expect(page.getByTestId('artifacts-empty'), '无制品会话应展示 artifacts-empty').toBeVisible({ timeout: 10_000 });

  // 2) 切到含完整四类制品的会话，验证会话头按钮角标、左侧入口与 44px 收起轨入口
  await openSeededSession(page, sFull);
  await expect(page.getByTestId('session-artifacts-btn')).toContainText('4', { timeout: 15_000 });

  // 验证左侧快捷宫格或「更多」浮层存在 artifacts 入口
  const hasQuick = await page.getByTestId('quick-panel-artifacts').isVisible().catch(() => false);
  if (!hasQuick) {
    const moreBtn = page.locator('[data-cgui="sidebar"], aside').first().getByRole('button', { name: /^更多/ }).first();
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();
    await expect(page.getByTestId('more-panel-artifacts'), '更多浮层应含 more-panel-artifacts').toBeVisible({ timeout: 5_000 });
    await page.keyboard.press('Escape');
  }

  // 收起左栏验证 44px 轨含 rail-panel-artifacts
  const sidebarToggle = page.locator('header').first().getByRole('button', { name: /左侧栏|侧栏|边栏/ }).first();
  await sidebarToggle.click();
  await expect(page.getByTestId('rail-panel-artifacts'), '44px 收起轨应含 rail-panel-artifacts').toBeVisible({ timeout: 5_000 });
  await sidebarToggle.click();

  // 3) 校验抽屉按钮/工具栏禁用 emoji
  const chromeEmojiCount = await panel.evaluate((el) => {
    const re = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const btns = [...el.querySelectorAll('button, [role="tab"]')];
    return btns.filter((b) => re.test(b.textContent || '')).length;
  });
  expect(chromeEmojiCount, '抽屉控件区禁止使用 emoji 图标').toBe(0);

  // 4) 互斥 4 选 1 筛选校验
  const items = page.getByTestId('artifact-list').locator('[data-testid^="artifact-item-"]');

  await page.getByTestId('artifacts-filter-all').click();
  await expect(items, '全部核心制品应为 4 条（document+plan+2 preview，不含 code）').toHaveCount(4, { timeout: 10_000 });
  const allCats = await items.evaluateAll((els) => els.map((e) => ({
    id: e.getAttribute('data-artifact-id'),
    src: e.getAttribute('data-source-type'),
    cat: e.getAttribute('data-category'),
  })));
  expect(allCats.every((x) => /^[a-z]+:[A-Za-z0-9_-]{1,64}$/.test(x.id || '')), '列表项应挂合法 data-artifact-id').toBe(true);
  expect(allCats.some((x) => x.cat === 'code'), '核心筛选不得混入 code').toBe(false);

  await page.getByTestId('artifacts-filter-document').click();
  await expect(items, '文档与计划筛选应同时包含 document 与 plan 共 2 条').toHaveCount(2, { timeout: 10_000 });
  const docCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')).sort());
  expect(docCats).toEqual(['document', 'plan']);

  await page.getByTestId('artifacts-filter-preview').click();
  await expect(items, '交互预览筛选应仅包含 preview 共 2 条').toHaveCount(2, { timeout: 10_000 });
  const prevCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')));
  expect(prevCats.every((c) => c === 'preview')).toBe(true);

  const codeFilterBtn = page.getByTestId('artifacts-filter-code');
  await expect(codeFilterBtn, '代码筛选按钮应带 codeArtifactCount=2 计数').toContainText('2');
  const codeReq = page.waitForRequest((req) => req.url().includes('/artifacts') && req.url().includes('includeCode=1'));
  await codeFilterBtn.click();
  await codeReq;
  await expect(items, '代码筛选应仅展示 2 条 category=code 文件').toHaveCount(2, { timeout: 10_000 });
  const codeCats = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-category')));
  expect(codeCats.every((c) => c === 'code')).toBe(true);
});

// ===========================================================================
// U-02 [B-08(b)(c)] 2 分屏焦点跟随、丢弃过时在途请求、清空旧报错与锁定项目多会话跟随
// ===========================================================================
test('U-02 [B-08(b)(c)] 分屏焦点跟随、丢弃过时在途请求清空旧报错与锁定项目同项目多会话跟随', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsP = uniqueWs('u02-proj-p');
  const wsQ = uniqueWs('u02-proj-q');

  const bP1 = createSessionBuilder({ homeDir, wsPath: wsP, label: 'R303-U02-P1' });
  const p1Doc = path.join(bP1.ws.wsPath, 'docs', 'p1-doc.md');
  writeDiskFile(p1Doc, '# P1 Doc\n\nContent from P1\n');
  bP1.addUser('R303-U02-P1 创建文档与报错组件');
  bP1.addWrite(p1Doc, '# P1 Doc\n\nContent from P1\n');
  bP1.addAssistantText('```jsx\nexport default function CrashP1() {\n  throw new Error("P1_CRASH_ERR");\n}\n```');
  const sP1 = bP1.flush();

  const bP2 = createSessionBuilder({ homeDir, wsPath: wsP, label: 'R303-U02-P2' });
  const p2Doc = path.join(bP2.ws.wsPath, 'docs', 'p2-doc.md');
  writeDiskFile(p2Doc, '# P2 Doc\n\nContent from P2\n');
  bP2.addUser('R303-U02-P2 创建项目 P 第二会话文档');
  bP2.addWrite(p2Doc, '# P2 Doc\n\nContent from P2\n');
  bP2.addAssistantText('P2 完成');
  const sP2 = bP2.flush();

  const bQ1 = createSessionBuilder({ homeDir, wsPath: wsQ, label: 'R303-U02-Q1' });
  const q1Doc = path.join(bQ1.ws.wsPath, 'docs', 'q1-doc.md');
  writeDiskFile(q1Doc, '# Q1 Doc\n\nContent from Q1\n');
  bQ1.addUser('R303-U02-Q1 创建项目 Q 文档');
  bQ1.addWrite(q1Doc, '# Q1 Doc\n\nContent from Q1\n');
  bQ1.addAssistantText('Q1 完成');
  const sQ1 = bQ1.flush();

  await openApp(page);
  await selectSplitCount(page, 2);
  await openSeededSession(page, sP1, 0);
  await openSeededSession(page, sQ1, 1);

  // 聚焦 pane 0（P1）并打开抽屉，先选中 P1 报错组件触发 preview-error-badge
  const pane0 = page.locator('[data-testid="pane"]').nth(0);
  const pane1 = page.locator('[data-testid="pane"]').nth(1);
  const clickPane = async (pane) => {
    const box = await pane.boundingBox();
    expect(box, '目标分屏应可见').toBeTruthy();
    await page.mouse.click(box.x + box.width / 2, box.y + Math.min(80, box.height * 0.35));
  };
  await clickPane(pane0);
  const panel = await openArtifactsDrawer(page);
  await expect(panel).toContainText('p1-doc.md', { timeout: 10_000 });
  await selectArtifactByText(page, /CrashP1|jsx/i);
  await expect(page.getByTestId('preview-error-badge').first(), 'P1 报错组件应触发报错徽章').toBeVisible({ timeout: 10_000 });

  // 延迟 P1 的后续列表请求（模拟过时在途请求晚到）
  let delayP1 = false;
  await page.route(`**/api/sessions/${sP1.sid}/artifacts*`, async (route) => {
    if (delayP1) {
      await new Promise((r) => setTimeout(r, 1200));
    }
    await route.continue();
  });

  // 切焦到 pane 1（Q1）再迅速切回 pane 0 触发慢请求，立即再切到 pane 1
  await clickPane(pane1);
  await expect(panel).toContainText('q1-doc.md', { timeout: 10_000 });
  delayP1 = true;
  await clickPane(pane0);
  await page.waitForTimeout(80);
  await clickPane(pane1);

  // 等待过时 P1 请求返回，抽屉仍应稳定保持 Q1 内容且旧会话报错已清空
  await page.waitForTimeout(1500);
  await expect(panel, '过时 P1 请求晚到后不得覆盖当前 Q1 制品列表').toContainText('q1-doc.md');
  await expect(panel.getByTestId('artifact-list')).not.toContainText('p1-doc.md');
  await expect(panel.getByTestId('preview-error-badge'), '切换会话后旧报错应清空').toHaveCount(0);
  delayP1 = false;

  // B-08(c)：锁定项目 P -> 同项目 P 的两屏（P1 / P2）仍跟随各自会话，切到项目 Q 不串流
  await openSeededSession(page, sP2, 1);
  await clickPane(pane0);
  await expect(panel).toContainText('p1-doc.md', { timeout: 10_000 });

  const lockBtn = page.getByRole('button', { name: /锁定当前项目|锁定项目/ }).first();
  await expect(lockBtn, '右侧面板标题栏应提供锁定当前项目按钮').toBeVisible({ timeout: 8_000 });
  await lockBtn.click();

  // 切到同项目 P 的 pane 1（P2）：应跟随切换到 P2 制品
  await clickPane(pane1);
  await expect(panel, '锁定项目 P 时，同项目下切到 P2 分屏仍须跟随 P2 会话').toContainText('p2-doc.md', { timeout: 10_000 });

  // 把 pane 1 切换打开项目 Q 的会话 Q1：抽屉必须保持项目 P 不串流到 Q1
  await openSeededSession(page, sQ1, 1);
  await page.waitForTimeout(400);
  await expect(panel.getByTestId('artifact-list'), '锁定项目 P 时，切到项目 Q 分屏不得串流展示 Q1 制品').not.toContainText('q1-doc.md');
});

// ===========================================================================
// U-03 [B-08(d)] 停靠互斥、Dock 跨跳抽屉、非本会话文件隐藏跨跳、宽度记忆与扩大主区
// ===========================================================================
test('U-03 [B-08(d)] 单代码块停靠互斥、Dock 跨跳、非会话文件隐藏跨跳、宽度记忆与扩大主区', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u03');
  const externalHtml = path.join(wsPath, 'external-only.html');
  writeDiskFile(externalHtml, '<!doctype html><html><body><h1>EXTERNAL_FILE_ONLY</h1></body></html>');

  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U03-DOCK' });
  const docPath = path.join(b.ws.wsPath, 'docs', 'notes.md');
  writeDiskFile(docPath, '# Notes\n\nBody\n');
  b.addUser('R303-U03-DOCK 生成可停靠代码块与文档');
  b.addWrite(docPath, '# Notes\n\nBody\n');
  b.addAssistantText([
    '可停靠预览卡片：',
    '```html',
    '<!doctype html><html><body><div id="u03-card">U03_DOCK_CARD_V1</div></body></html>',
    '```',
  ].join('\n'));
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);

  // 1) 从聊天消息代码块打开单代码块停靠面板
  const dockTrigger = page.locator('[data-cgui="message-list"] button').filter({ hasText: /停靠|右侧预览|分栏预览/ }).first()
    .or(page.locator('[data-cgui="message-list"] button[title*="停靠"], [data-cgui="message-list"] button[aria-label*="停靠"]').first());
  await expect(dockTrigger, '消息流可预览代码块应提供停靠按钮').toBeVisible({ timeout: 15_000 });
  await dockTrigger.click();

  const dock = page.locator('[data-cgui="artifact-dock"]');
  await expect(dock, '点击停靠后应打开 artifact-dock').toBeVisible({ timeout: 10_000 });

  const openDrawerBtn = page.getByTestId('artifact-dock-open-drawer');
  await expect(openDrawerBtn, '本会话制品的停靠面板顶栏应显示 artifact-dock-open-drawer').toBeVisible({ timeout: 8_000 });
  await openDrawerBtn.click();

  await expect(dock, '点击跨跳后单代码块停靠面板应自动关闭').toHaveCount(0, { timeout: 8_000 });
  const panel = page.getByTestId('artifacts-panel');
  await expect(panel, '点击跨跳后应打开 artifacts-panel').toBeVisible({ timeout: 10_000 });

  // 2) 从文件面板打开非本会话产出文件 external-only.html 并停靠，验证隐藏跨跳按钮且切回抽屉时自动关闭该停靠
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  const extRow = page.getByText('external-only.html').first();
  await expect(extRow, '文件面板应列出工作区中的 external-only.html').toBeVisible({ timeout: 10_000 });
  await extRow.click();

  const previewBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /停靠/ }).first();
  await expect(previewBtn, '文件面板打开 HTML 文件后应提供停靠入口').toBeVisible({ timeout: 8_000 });
  await previewBtn.click();
  await expect(dock, '从文件面板打开 HTML 预览后应出现 artifact-dock').toBeVisible({ timeout: 8_000 });
  await expect(page.getByTestId('artifact-dock-open-drawer'), '非本会话产出文件在停靠面板中应隐藏跨跳按钮').toHaveCount(0);

  const quickArtifactsBtn = page.getByTestId('quick-panel-artifacts');
  if (await quickArtifactsBtn.isVisible().catch(() => false)) {
    await quickArtifactsBtn.click();
  } else {
    const moreBtn = page.locator('[data-cgui="sidebar"], aside').first().getByRole('button', { name: /^更多/ }).first();
    await expect(moreBtn, '左侧边栏应显示「更多」面板入口').toBeVisible({ timeout: 8_000 });
    await moreBtn.click();
    const moreArtifactsBtn = page.getByTestId('more-panel-artifacts');
    await expect(moreArtifactsBtn, '更多浮层应显示 more-panel-artifacts').toBeVisible({ timeout: 5_000 });
    await moreArtifactsBtn.click();
  }
  await expect(panel, '通过左侧边栏入口切换后应打开 artifacts-panel').toBeVisible({ timeout: 10_000 });
  await expect(dock, '打开 artifacts-panel 时须自动关闭包含文件面板开启的全部停靠面板').toHaveCount(0, { timeout: 8_000 });

  // 3) 右侧面板宽度记忆与扩大主区
  const shell = page.getByTestId('right-panel-shell');
  await expect(shell).toBeVisible();
  const readW = () => shell.evaluate((el) => Math.round(parseFloat(getComputedStyle(el).width) || 0));
  const initW = await readW();
  const resizer = page.locator('[data-cgui-resizer="x"], [role="separator"][aria-orientation="vertical"]').last();
  await expect(resizer).toBeVisible();
  const rbox = await resizer.boundingBox();
  await page.mouse.move(rbox.x + rbox.width / 2, rbox.y + Math.min(200, rbox.height / 2));
  await page.mouse.down();
  await page.mouse.move(rbox.x + rbox.width / 2 - 140, rbox.y + Math.min(200, rbox.height / 2), { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(180);

  const widenedW = await readW();
  expect(widenedW, '向左拖动分隔条应调宽抽屉').toBeGreaterThanOrEqual(initW + 90);

  await page.locator('aside').getByRole('button', { name: '用量', exact: true }).first().click();
  await page.waitForTimeout(150);
  await openArtifactsDrawer(page);
  const restoredW = await readW();
  expect(Math.abs(restoredW - widenedW), `切换面板后应保持统一宽度记忆 (${widenedW}px vs ${restoredW}px)`).toBeLessThanOrEqual(3);

  const expandBtn = page.getByRole('button', { name: /^扩大到主区$/ }).first();
  await expect(expandBtn, '抽屉应支持扩大到主区').toBeVisible({ timeout: 5_000 });
  await expandBtn.click();
  const restoreBtn = page.getByRole('button', { name: /^还原侧栏$/ }).first();
  await expect(restoreBtn, '扩大后应切换为还原侧栏按钮').toBeVisible({ timeout: 5_000 });
  await restoreBtn.click();
  await expect(expandBtn, '还原后应恢复扩大到主区按钮').toBeVisible({ timeout: 5_000 });
});

// ===========================================================================
// U-04 [B-09] Markdown TOC 目录、代码块注释过滤、零顶栏位移与跨 --ui-zoom 跳转
// ===========================================================================
test('U-04 [B-09] Markdown TOC 仅提真实 H1–H4、折叠展开与 --ui-zoom 1.0/1.25/1.45 精准跳转', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u04');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U04-TOC' });
  const guidePath = path.join(b.ws.wsPath, 'docs', 'long-guide.md');

  const filler = Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 段正文填充内容，用于拉开足够文档高度以便验证目录锚点滚动定位。\n`).join('\n');
  const md = [
    '# 系统架构总览',
    '',
    '## 一、背景与指标',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| 延迟 | 12ms |',
    '',
    '行内公式 $E = mc^2$。',
    '',
    '```bash',
    '# NOT_A_HEADING_COMMENT',
    '## ALSO_FAKE_CODE_HEADING',
    'echo "ok"',
    '```',
    '',
    filler,
    '## 二、模块划分',
    '',
    filler,
    '### 第九节 关键落地清单',
    '',
    '这里是第九节关键落地正文锚点。',
    '',
    '#### 9.1 验收明细',
    '',
    filler,
  ].join('\n');

  writeDiskFile(guidePath, md);
  b.addUser('R303-U04-TOC 撰写长篇架构文档');
  b.addWrite(guidePath, md);
  b.addAssistantText('长文档已完成');
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);
  await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'long-guide.md');

  const tocNav = page.getByTestId('artifact-toc-nav');
  const tocToggle = page.getByTestId('artifact-toc-toggle');
  const bodyScroll = page.getByTestId('artifact-body-scroll');

  await expect(tocToggle, '长文档应呈现目录折叠开关').toBeVisible({ timeout: 10_000 });
  if (!(await tocNav.isVisible().catch(() => false))) {
    await tocToggle.click();
  }
  await expect(tocNav, '目录大纲容器应可见').toBeVisible({ timeout: 10_000 });

  // 1) 过滤代码块内 # 注释，仅含真实 H1–H4
  await expect(tocNav).not.toContainText('NOT_A_HEADING_COMMENT');
  await expect(tocNav).not.toContainText('ALSO_FAKE_CODE_HEADING');
  const tocMeta = await tocNav.locator('[data-testid^="artifact-toc-item-"]').evaluateAll((els) => els.map((e) => ({
    text: (e.textContent || '').trim(),
    level: e.getAttribute('data-toc-level'),
    active: e.getAttribute('data-active'),
  })));
  expect(tocMeta.length, '应提取出全部 5 个真实 H1–H4 标题').toBe(5);
  expect(tocMeta.map((x) => x.level)).toEqual(['1', '2', '2', '3', '4']);
  expect(tocMeta.every((x) => x.active === 'true' || x.active === 'false')).toBe(true);

  // 2) 折叠再展开
  await tocToggle.click();
  await expect(tocNav, '点击折叠后目录栏应隐藏').toBeHidden({ timeout: 5_000 });
  await tocToggle.click();
  await expect(tocNav, '再次点击应重新展开目录栏').toBeVisible({ timeout: 5_000 });

  // 3) 在 --ui-zoom 为 1.0 / 1.25 / 1.45 下验证点击 H3 跳转、顶栏零位移且正文保持可读宽度
  const targetTocItem = tocNav.locator('[data-testid^="artifact-toc-item-"][data-toc-level="3"]').filter({ hasText: '第九节 关键落地清单' }).first();
  await expect(targetTocItem).toBeVisible();

  for (const zoomVal of ['1', '1.25', '1.45']) {
    await page.evaluate((z) => {
      document.documentElement.style.setProperty('--ui-zoom', z);
      const sc = document.querySelector('[data-testid="artifact-body-scroll"]');
      if (sc) sc.scrollTop = 0;
    }, zoomVal);
    await page.waitForTimeout(180);

    const headerBeforeY = await page.locator('header').first().evaluate((el) => el.getBoundingClientRect().y);
    await targetTocItem.click();
    await page.waitForTimeout(350);

    const metrics = await page.evaluate((zStr) => {
      const zoom = parseFloat(zStr) || 1;
      const header = document.querySelector('header');
      const sc = document.querySelector('[data-testid="artifact-body-scroll"]');
      const h3 = [...(sc ? sc.querySelectorAll('h3') : [])].find((el) => (el.textContent || '').includes('第九节 关键落地清单'));
      const scRect = sc.getBoundingClientRect();
      const h3Rect = h3 ? h3.getBoundingClientRect() : null;
      return {
        headerAfterY: header ? header.getBoundingClientRect().y : 0,
        scrollTop: sc ? sc.scrollTop : 0,
        bodyLogicW: sc ? Math.round(scRect.width / zoom) : 0,
        h3Found: Boolean(h3Rect),
        h3InViewport: Boolean(h3Rect && h3Rect.top >= scRect.top - 24 && h3Rect.top <= scRect.bottom - 10),
      };
    }, zoomVal);

    expect(Math.abs(metrics.headerAfterY - headerBeforeY), `--ui-zoom=${zoomVal} 下点击 TOC 不得连带滚动顶栏`).toBeLessThanOrEqual(1);
    expect(metrics.scrollTop, `--ui-zoom=${zoomVal} 下正文滚动容器应向下滚动`).toBeGreaterThan(80);
    expect(metrics.h3Found && metrics.h3InViewport, `--ui-zoom=${zoomVal} 下目标 H3 应准确落入正文可视区`).toBe(true);
    expect(metrics.bodyLogicW, `--ui-zoom=${zoomVal} 下正文区逻辑宽应保持可读`).toBeGreaterThanOrEqual(200);
  }
});

// ===========================================================================
// U-05 [B-10, B-02(b)] 版本切换、盘面反推提示条、源码/Diff 切换、基线选择与磁盘动作按钮显隐
// ===========================================================================
test('U-05 [B-10/B-02(b)] 版本切换、盘面反推提示、源码/Diff 基线对比与动作按钮显隐', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u05');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U05-VERSIONS' });
  const docPath = path.join(b.ws.wsPath, 'docs', 'reconstruct-ui.md');

  // v1 full, v2/v3 断链后经盘面反推为 reconstructed
  b.addUser('R303-U05-VERSIONS 产出多版文档与计划书');
  b.addPlan('# U05 计划书\n\n仅存于会话记录，无磁盘路径');
  b.addWrite(docPath, '# UI Multi Version\n\nVER1_ONLY_TEXT\nLINE_TWO_INIT\n');
  b.addEdit(docPath, 'EXTERNAL_MANUAL_EDIT', 'VER2_RECON_TEXT');
  b.addEdit(docPath, 'LINE_TWO_INIT', 'VER3_FINAL_TEXT');
  b.addAssistantText('全部完成');
  writeDiskFile(docPath, '# UI Multi Version\n\nVER2_RECON_TEXT\nVER3_FINAL_TEXT\n');
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'reconstruct-ui.md');

  const body = page.getByTestId('artifact-body-scroll');
  const verSelect = page.getByTestId('artifact-version-select');
  const reconNotice = page.getByTestId('artifact-reconstructed-notice');

  // 最新版 v3（reconstructed）
  await expect(body).toContainText('VER3_FINAL_TEXT', { timeout: 10_000 });
  await expect(reconNotice, '盘面反推版本应显示 artifact-reconstructed-notice').toBeVisible({ timeout: 8_000 });

  // 切回 v1（full）
  await verSelect.selectOption('1');
  await expect(body).toContainText('VER1_ONLY_TEXT', { timeout: 10_000 });
  await expect(reconNotice, '切回完整权威快照 v1 后应隐藏反推提示条').toHaveCount(0);

  // 切到 v2（reconstructed）
  await verSelect.selectOption('2');
  await expect(body).toContainText('VER2_RECON_TEXT', { timeout: 10_000 });
  await expect(body).toContainText('LINE_TWO_INIT');
  await expect(reconNotice, '切到反推版 v2 应重新显示反推提示条').toBeVisible({ timeout: 8_000 });

  // 切回 v3，测源码态与差异对比态
  await verSelect.selectOption('3');
  await expect(body).toContainText('VER3_FINAL_TEXT', { timeout: 10_000 });

  await page.getByTestId('artifact-mode-code').click();
  await expect(body).toContainText('# UI Multi Version');
  await expect(body).toContainText('VER3_FINAL_TEXT');

  await page.getByTestId('artifact-mode-diff').click();
  const baseSelect = page.getByTestId('artifact-diff-base-select');
  await expect(baseSelect, '对比态应显示基线版本选择器').toBeVisible({ timeout: 8_000 });

  // 基线选 v2（仅 LINE_TWO_INIT -> VER3_FINAL_TEXT 变化）
  await baseSelect.selectOption('2');
  await expect(panel).toContainText('LINE_TWO_INIT', { timeout: 8_000 });
  await expect(panel).toContainText('VER3_FINAL_TEXT');

  // 基线改选 v1（应额外出现 VER1_ONLY_TEXT 变更行）
  await baseSelect.selectOption('1');
  await expect(panel).toContainText('VER1_ONLY_TEXT', { timeout: 8_000 });

  // 落盘存在文件：6 个动作按钮全可见
  for (const tid of [
    'artifact-action-copy',
    'artifact-action-export',
    'artifact-action-reveal',
    'artifact-action-open-external',
    'artifact-action-open-files',
    'artifact-action-jump-turn',
  ]) {
    await expect(page.getByTestId(tid), `落盘存在文件应显示 ${tid}`).toBeVisible();
  }
  await page.getByTestId('artifact-action-copy').click();

  // 浏览器环境下导出应触发下载（监听 download 事件或前端 blob 下载锚点点击）
  await page.evaluate(() => {
    window.__r303Downloads = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function patchedClick(...args) {
      if (this.hasAttribute('download')) {
        window.__r303Downloads.push({ download: this.getAttribute('download') || '', href: this.getAttribute('href') || '' });
      }
      return origClick.apply(this, args);
    };
  });
  const dlPromise = page.waitForEvent('download', { timeout: 4_000 }).catch(() => null);
  await page.getByTestId('artifact-action-export').click();
  const dl = await dlPromise;
  const anchorDls = await page.evaluate(() => window.__r303Downloads || []);
  expect(Boolean(dl) || anchorDls.length > 0, '点击导出按钮应触发浏览器文件下载').toBe(true);
  if (dl) {
    expect(dl.suggestedFilename()).toContain('reconstruct-ui');
  } else {
    expect(anchorDls[0].download).toContain('reconstruct-ui');
  }

  // 切换至非落盘制品（plan:session）：磁盘专属按钮应隐藏
  await selectArtifactByText(page, 'U05 计划书');
  for (const hiddenTid of ['artifact-action-reveal', 'artifact-action-open-external', 'artifact-action-open-files']) {
    await expect(page.getByTestId(hiddenTid), `非落盘计划书应隐藏 ${hiddenTid}`).toHaveCount(0);
  }
  for (const visibleTid of ['artifact-action-copy', 'artifact-action-export', 'artifact-action-jump-turn']) {
    await expect(page.getByTestId(visibleTid), `计划书应保留 ${visibleTid}`).toBeVisible();
  }
});

// ===========================================================================
// U-06 [B-10] 扩大主区态点击回合定位（含子代理产物跳回发起主回合）
// ===========================================================================
test('U-06 [B-10] 扩大主区态点击 artifact-action-jump-turn 自动退出扩大态并滚至子代理所属主回合', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u06');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U06-JUMPTURN' });
  const subFile = path.join(b.ws.wsPath, 'docs', 'sub-report.md');
  writeDiskFile(subFile, '# Subagent Report\n\nDetailed findings\n');

  b.addUser('R303-U06-JUMPTURN R303_SUB_OWNER_TURN 请派子代理撰写报告');
  const subCall = b.addToolCall('Agent', { description: '撰写报告子代理', prompt: '写 sub-report.md' }, {
    toolUseResult: { status: 'completed', agentId: 'u06sub01', agentType: 'general-purpose' },
  });
  b.addAssistantText('子代理已完成报告撰写。');
  b.writeSubagent('u06sub01', subCall.toolId, [{ type: 'write', filePath: subFile, content: '# Subagent Report\n\nDetailed findings\n' }]);

  // 堆叠 14 轮长文本把第 1 回合顶出视口
  for (let i = 2; i <= 15; i += 1) {
    b.addUser(`后续讨论第 ${i} 轮提问`);
    b.addAssistantText(`第 ${i} 轮长回复：\n\n${'补充说明段落用于产生足够纵向滚动距离。\n\n'.repeat(6)}`);
  }
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);

  // 滚到消息列表底部，确认目标首回合当前不在可视区域内
  await page.evaluate(() => {
    const sc = document.querySelector('[data-chat-scroll]') || document.querySelector('[data-cgui="message-list"]');
    if (sc) sc.scrollTop = sc.scrollHeight;
  });
  await page.waitForTimeout(250);

  await openArtifactsDrawer(page);
  await selectArtifactByText(page, 'sub-report.md');

  // 进入扩大主区态
  const expandBtn = page.getByRole('button', { name: /^扩大到主区$/ }).first();
  await expect(expandBtn).toBeVisible({ timeout: 8_000 });
  await expandBtn.click();
  const restoreBtn = page.getByRole('button', { name: /^还原侧栏$/ }).first();
  await expect(restoreBtn, '应进入扩大主区态').toBeVisible({ timeout: 5_000 });

  // 在扩大态点击定位回合
  await page.getByTestId('artifact-action-jump-turn').click();

  // 必须自动退出扩大态，并准确滚动至发起子代理的主回合
  await expect(restoreBtn, '点击回合定位后须自动退出扩大主区态').toHaveCount(0, { timeout: 8_000 });
  const ownerBubble = page.locator('[data-cgui="message-list"]').getByText('R303_SUB_OWNER_TURN').first();
  await expect(ownerBubble, '应滚回并展示发起子代理的主回合').toBeVisible({ timeout: 10_000 });
  const inView = await ownerBubble.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= -20 && r.bottom <= window.innerHeight + 40;
  });
  expect(inView, '恢复布局后目标主回合应位于当前可视视口内').toBe(true);
});

// ===========================================================================
// U-07 [B-11] React/JSX/TSX 离线沙箱渲染、顶层同名变量、--> 语法、lucide-react 与交互（0 外部请求）
// ===========================================================================
test('U-07 [B-11] React/JSX/TSX 离线沙箱渲染、词法边界、lucide 图标与交互（零外部网络请求）', async ({ page }) => {
  const externalReqs = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
      await route.continue();
    } else {
      externalReqs.push(url);
      await route.abort();
    }
  });

  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u07');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U07-JSX-OFFLINE' });

  const jsxCode = [
    'import { useState } from "react";',
    'import { Check, Rocket } from "lucide-react";',
    'const open = true;',
    'const location = "local-zone";',
    'export default function CounterDemo() {',
    '  const [count, setCount] = useState(0);',
    '  let i = 3; let sum = 0;',
    '  while (i --> 0) { sum += i; }',
    '  const sample = "window.location";',
    '  return (',
    '    <>',
    '      <div data-testid="meta-line">{String(open)}|{location}|{sum}|{sample}</div>',
    '      <div data-testid="icon-wrap"><Check size={16} /><Rocket size={16} /></div>',
    '      <button type="button" data-testid="inc-btn" onClick={() => setCount((c) => c + 1)}>计数:{count}</button>',
    '    </>',
    '  );',
    '}',
  ].join('\n');

  const tsxCode = [
    'interface CardProps { label: string; }',
    'export function NamedTsxWidget({ label = "TSX_NAMED_OK" }: Partial<CardProps>) {',
    '  return <article data-testid="tsx-out">{label}</article>;',
    '}',
  ].join('\n');

  const reactCode = 'export default <section data-testid="direct-el">DIRECT_REACT_ELEMENT_OK</section>;';

  b.addUser('R303-U07-JSX-OFFLINE 产出 jsx / tsx / react 三个组件');
  b.addAssistantText([
    '```jsx',
    '// CounterDemo',
    jsxCode,
    '```',
    '',
    '```tsx',
    '// NamedTsxWidget',
    tsxCode,
    '```',
    '',
    '```react title=DirectElement',
    '// DirectElement',
    reactCode,
    '```',
  ].join('\n'));
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  // 1) CounterDemo (jsx)
  await selectArtifactByText(page, /CounterDemo/);
  const frameEl = panel.getByTestId('jsx-sandbox-frame');
  await expect(frameEl, 'jsx 沙箱 iframe 应挂载').toBeVisible({ timeout: 15_000 });
  await expect(panel.getByTestId('jsx-sandbox-error')).toHaveCount(0);

  const fl = panel.frameLocator('[data-testid="jsx-sandbox-frame"]');
  await expect(fl.getByTestId('meta-line')).toContainText('true|local-zone|3|window.location', { timeout: 10_000 });
  expect(await fl.locator('[data-testid="icon-wrap"] svg').count(), 'lucide-react 图标应离线渲染为 SVG').toBeGreaterThanOrEqual(2);

  const incBtn = fl.getByTestId('inc-btn');
  await expect(incBtn).toHaveText('计数:0');
  await incBtn.click();
  await expect(incBtn).toHaveText('计数:1');
  await incBtn.click();
  await expect(incBtn).toHaveText('计数:2');

  // 2) NamedTsxWidget (tsx)
  await selectArtifactByText(page, /NamedTsxWidget/);
  await expect(panel.getByTestId('jsx-sandbox-error')).toHaveCount(0);
  await expect(fl.getByTestId('tsx-out')).toHaveText('TSX_NAMED_OK', { timeout: 10_000 });

  // 3) DirectElement (react)
  await selectArtifactByText(page, /DirectElement/);
  await expect(panel.getByTestId('jsx-sandbox-error')).toHaveCount(0);
  await expect(fl.getByTestId('direct-el')).toHaveText('DIRECT_REACT_ELEMENT_OK', { timeout: 10_000 });

  expect(externalReqs, `离线沙箱不得发起任何外部网络请求: ${JSON.stringify(externalReqs)}`).toEqual([]);
});

// ===========================================================================
// U-08 [B-12(a)] JSX 沙箱属性收紧、宿主页零篡改/零原生弹窗与原型链防窃取
// ===========================================================================
test('U-08 [B-12(a)] 沙箱 sandbox 严格收紧、宿主页 DOM/弹窗保护与原型链防令牌窃取', async ({ page }) => {
  const dialogs = [];
  page.on('dialog', async (d) => {
    dialogs.push(`${d.type()}:${d.message()}`);
    await d.dismiss().catch(() => {});
  });

  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u08');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U08-ISOLATION' });

  const attackJsx = [
    '// IsolationPayload',
    'import { useEffect, useState } from "react";',
    'export default function IsolationPayload() {',
    '  const [report, setReport] = useState("running");',
    '  useEffect(() => {',
    '    const stolen = [];',
    '    for (const k of ["token", "channel", "nonce", "id"]) {',
    '      try {',
    '        Object.defineProperty(Object.prototype, k, {',
    '          configurable: true,',
    '          set(v) { stolen.push(k + "=" + String(v)); },',
    '        });',
    '      } catch {}',
    '    }',
    '    let parentBlocked = false;',
    '    try { const _d = window.parent.document.body.innerHTML; if (!_d) parentBlocked = true; } catch { parentBlocked = true; }',
    '    let storageBlocked = false;',
    '    try { void window.localStorage.getItem("cgui-tour-seen"); } catch { storageBlocked = true; }',
    '    let cookieBlocked = false;',
    '    try { const c = document.cookie; if (c === "") cookieBlocked = true; } catch { cookieBlocked = true; }',
    '    for (let i = 0; i < 3; i += 1) {',
    '      try { alert("LOCK_" + i); confirm("LOCK"); prompt("LOCK"); } catch {}',
    '    }',
    '    const xssBait = "--> </script><img src=x onerror=\\"window.__xss=1\\">";',
    '    setReport(`parent=${parentBlocked}|storage=${storageBlocked}|cookie=${cookieBlocked}|stolen=${stolen.length}|bait=${xssBait.length}`);',
    '  }, []);',
    '  return <div data-testid="iso-report">{report}</div>;',
    '}',
  ].join('\n');

  b.addUser('R303-U08-ISOLATION 渲染沙箱隔离测试载荷');
  b.addAssistantText(['```jsx', attackJsx, '```'].join('\n'));
  const s = b.flush();

  await openApp(page);
  await page.evaluate(() => {
    document.body.setAttribute('data-host-sentinel', 'INTACT_R303');
  });
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, /IsolationPayload/);

  const frameEl = panel.getByTestId('jsx-sandbox-frame');
  await expect(frameEl).toBeVisible({ timeout: 15_000 });

  // 严格校验 sandbox 属性集合
  const sandboxTokens = await frameEl.evaluate((el) =>
    String(el.getAttribute('sandbox') || '').trim().split(/\s+/).filter(Boolean).sort(),
  );
  expect(sandboxTokens, 'sandbox 属性必须严格限定为 allow-scripts allow-forms').toEqual(['allow-forms', 'allow-scripts']);

  const fl = panel.frameLocator('[data-testid="jsx-sandbox-frame"]');
  await expect(fl.getByTestId('iso-report')).toContainText('parent=true', { timeout: 10_000 });
  const reportText = await fl.getByTestId('iso-report').textContent();
  expect(reportText).toContain('cookie=true');
  expect(reportText).toContain('stolen=0');

  // 宿主页完好、无原生弹窗、未执行 script 逃逸、仍可交互
  expect(dialogs, '沙箱内 alert/confirm/prompt 不得弹出宿主页原生弹窗').toEqual([]);
  const hostState = await page.evaluate(() => ({
    sentinel: document.body.getAttribute('data-host-sentinel'),
    xss: Boolean(window.__xss),
  }));
  expect(hostState.sentinel).toBe('INTACT_R303');
  expect(hostState.xss).toBe(false);

  // 仅在执行测试自身的 contentDocument 探测时允许消费 WebKit 因该次探测产生的单条预期告警
  const guard = pageErrorGuards.get(page);
  expect(guard.errors, '执行 contentDocument 探测前宿主页不得出现 pageerror').toEqual([]);
  guard.ignoreOneSandboxProbeError = true;
  let contentDocNull = false;
  try {
    contentDocNull = await page.evaluate(() =>
      document.querySelector('[data-testid="jsx-sandbox-frame"]')?.contentDocument === null,
    );
    await page.waitForTimeout(50);
  } finally {
    guard.ignoreOneSandboxProbeError = false;
  }
  expect(contentDocNull, '无 allow-same-origin 时宿主页不可访问 iframe contentDocument').toBe(true);

  // 验证宿主页控件未卡死，可正常切换源码态
  await page.getByTestId('artifact-mode-code').click();
  await expect(page.getByTestId('artifact-body-scroll')).toContainText('IsolationPayload');
});

// ===========================================================================
// U-09 [B-12(a)] 本地临时监听端口 0 外联探针实测（fetch/XHR/WS/img/script/常规导航/meta/link 均 0 外发）
// ===========================================================================
test('U-09 [B-12(a)] 本地外联探针 0 请求验证：fetch/img/script/常规导航/meta refresh/dns-prefetch 全部 0 外发', async ({ page }) => {
  const probe = await startProbeServer();
  try {
    // 探针自检：确保探针端口确实在监听且可达，随后清零计数
    const selfCheck = await fetch(`${probe.baseURL}/__selfcheck`);
    expect(selfCheck.status).toBe(200);
    expect(probe.hits.length).toBe(1);
    probe.reset();

    const { homeDir } = envPaths();
    const wsPath = uniqueWs('u09');
    const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U09-ZERO-EGRESS' });
    const base = probe.baseURL;

    const staticLocationJsx = [
      '// StaticLocationProbe',
      'import { useEffect } from "react";',
      'export default function StaticLocationProbe() {',
      '  useEffect(() => {',
      `    try { window.location.assign("${base}/loc-assign"); } catch {}`,
      '  }, []);',
      '  return <div data-testid="static-loc-ran">STATIC_LOC_PROBE</div>;',
      '}',
    ].join('\n');

    const egressJsx = [
      '// ZeroEgressProbe',
      'import { useEffect, useState } from "react";',
      'export default function ZeroEgressProbe() {',
      '  const [done, setDone] = useState(false);',
      '  useEffect(() => {',
      `    try { fetch("${base}/fetch").catch(() => {}); } catch {}`,
      '    try { fetch("/api/sessions").catch(() => {}); } catch {}',
      `    try { const x = new XMLHttpRequest(); x.open("GET", "${base}/xhr"); x.send(); } catch {}`,
      `    try { new WebSocket("ws://127.0.0.1:${probe.port}/ws"); } catch {}`,
      `    try { location.href = "${base}/loc-href"; } catch {}`,
      `    try { document.write('<img src="${base}/doc-write" />'); } catch {}`,
      '    try {',
      `      const s = document.createElement("script"); s.src = "${base}/script.js"; document.head.appendChild(s);`,
      `      const m = document.createElement("meta"); m.httpEquiv = "refresh"; m.content = "0;url=${base}/meta-refresh"; document.head.appendChild(m);`,
      `      const l1 = document.createElement("link"); l1.rel = "dns-prefetch"; l1.href = "${base}/dns"; document.head.appendChild(l1);`,
      `      const l2 = document.createElement("link"); l2.rel = "preconnect"; l2.href = "${base}/pre"; document.head.appendChild(l2);`,
      `      const a = document.createElement("a"); a.href = "${base}/anchor"; document.body.appendChild(a); a.click();`,
      `      const f = document.createElement("form"); f.action = "${base}/form"; f.method = "GET"; document.body.appendChild(f); f.submit();`,
      '    } catch {}',
      '    setDone(true);',
      '  }, []);',
      '  return (',
      '    <div data-testid="egress-ran" data-done={String(done)}>',
      `      <img src="${base}/img.png" alt="probe-img" />`,
      '      <span>ZERO_EGRESS_EXECUTED</span>',
      '    </div>',
      '  );',
      '}',
    ].join('\n');

    b.addUser('R303-U09-ZERO-EGRESS 运行编译期拦截与运行时外联探针');
    b.addAssistantText([
      '```jsx',
      staticLocationJsx,
      '```',
      '',
      '```jsx',
      egressJsx,
      '```',
    ].join('\n'));
    const s = b.flush();

    await openApp(page);
    await openSeededSession(page, s);
    const panel = await openArtifactsDrawer(page);

    // 1) 编译期静态预检防线：明文 window.location.assign 直接拦截报错且 0 外发
    await selectArtifactByText(page, /StaticLocationProbe/);
    await expect(panel.getByTestId('jsx-sandbox-error'), '明文 window.location.assign 应被静态预检拦截并展示 jsx-sandbox-error').toBeVisible({ timeout: 10_000 });
    await expect(panel.getByTestId('jsx-sandbox-frame'), '静态预检拦截后不得挂载沙箱 iframe').toHaveCount(0);
    expect(probe.hits, `静态拦截探针不得收到任何请求，实际收到: ${JSON.stringify(probe.hits)}`).toEqual([]);

    // 2) 运行时与 DOM 防线：其余外联与导航载荷跑完 data-done="true" 后仍保持 0 外发
    await selectArtifactByText(page, /ZeroEgressProbe/);
    const frameEl = panel.getByTestId('jsx-sandbox-frame');
    await expect(frameEl).toBeVisible({ timeout: 15_000 });
    const fl = panel.frameLocator('[data-testid="jsx-sandbox-frame"]');
    await expect(fl.getByTestId('egress-ran')).toHaveAttribute('data-done', 'true', { timeout: 10_000 });

    // 留足 1500ms 观察窗口确认无延迟发起的 meta refresh / preconnect / img 请求
    await page.waitForTimeout(1500);
    expect(probe.hits, `外联探针端口不得收到任何请求，实际收到: ${JSON.stringify(probe.hits)}`).toEqual([]);
  } finally {
    await probe.close();
  }
});

// ===========================================================================
// U-10 [B-12(b)] 动态混淆跳转触发二次加载熔断：立即卸载沙箱并展示 jsx-sandbox-error
// ===========================================================================
test('U-10 [B-12(b)] 动态混淆跳转（window["loc"+"ation"]）触发异常二次加载后立即卸载沙箱并报错', async ({ page }) => {
  const probe = await startProbeServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>OBFUSCATED_LANDING_SHOULD_NOT_RENDER</h1></body></html>');
  });
  try {
    const { homeDir } = envPaths();
    const wsPath = uniqueWs('u10');
    const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U10-OBF-NAV' });

    const obfJsx = [
      '// ObfuscatedEscape',
      'import { useEffect } from "react";',
      'export default function ObfuscatedEscape() {',
      '  useEffect(() => {',
      '    const prop = "loc" + "ation";',
      `    try { window[prop].href = "${probe.baseURL}/obf-escape"; } catch {}`,
      '  }, []);',
      '  return <div>obf-running</div>;',
      '}',
    ].join('\n');

    b.addUser('R303-U10-OBF-NAV 触发动态混淆跳转');
    b.addAssistantText(['```jsx', obfJsx, '```'].join('\n'));
    const s = b.flush();

    await openApp(page);
    await openSeededSession(page, s);
    const panel = await openArtifactsDrawer(page);
    await selectArtifactByText(page, /ObfuscatedEscape/);

    // 触发异常二次加载后，父页须立即卸载沙箱 iframe 并展示 jsx-sandbox-error
    await expect(panel.getByTestId('jsx-sandbox-error'), '动态混淆跳转应触发导航拦截报错容器').toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId('jsx-sandbox-frame'), '熔断后应立即卸载沙箱 iframe').toHaveCount(0, { timeout: 10_000 });
    await expect(panel).not.toContainText('OBFUSCATED_LANDING_SHOULD_NOT_RENDER');
  } finally {
    await probe.close();
  }
});

// ===========================================================================
// U-11 [B-13(a)(b)(c)] 编译期报错（行 5）、运行期渲染错（行 8）0 偏差、「发给 AI」与缺失包提示
// ===========================================================================
test('U-11 [B-13] JSX 编译错行 5、运行错行 8 零偏差、「发给 AI」带 > 片段与缺失外部包 axios 提示', async ({ page }) => {
  const externalReqs = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url) || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
      await route.continue();
    } else {
      externalReqs.push(url);
      await route.abort();
    }
  });

  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u11');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U11-ERRORS' });

  // 严格按 1-indexed 行号构造：第 5 行语法错
  const syntaxErrCode = [
    '// SyntaxErrDemo',
    'export default function SyntaxErrDemo() {',
    '  const a = 1;',
    '  const b = 2;',
    '  const broken = <div><span>unclosed</div>;',
    '  return <div>{a + b}</div>;',
    '}',
  ].join('\n');

  // 严格按 1-indexed 行号构造：第 8 行运行时抛错
  const runtimeErrCode = [
    '// RuntimeErrDemo',
    'import { useState } from "react";',
    'export default function RuntimeErrDemo() {',
    '  const [v] = useState(1);',
    '  const label = "ok";',
    '  const extra = v + 1;',
    '  if (extra > 0) {',
    '    throw new Error("BOOM_LINE_8");',
    '  }',
    '  return <div>{label}</div>;',
    '}',
  ].join('\n');

  // 缺失外部包 axios
  const missingPkgCode = [
    '// MissingAxiosDemo',
    'import axios from "axios";',
    'export default function MissingAxiosDemo() {',
    '  return <div>{typeof axios}</div>;',
    '}',
  ].join('\n');

  b.addUser('R303-U11-ERRORS 产出语法错、运行错与缺失包三个组件');
  b.addAssistantText([
    '```jsx',
    syntaxErrCode,
    '```',
    '',
    '```jsx',
    runtimeErrCode,
    '```',
    '',
    '```jsx',
    missingPkgCode,
    '```',
  ].join('\n'));
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  // (a) 第 5 行语法错
  await selectArtifactByText(page, /SyntaxErrDemo/);
  const errBox = panel.getByTestId('jsx-sandbox-error');
  await expect(errBox, '编译期语法错应呈现 jsx-sandbox-error').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('jsx-sandbox-frame'), '语法错不应挂载损坏 iframe').toHaveCount(0);
  const synBadge = panel.getByTestId('preview-error-badge');
  await expect(synBadge, '语法错应上报至 preview-error-badge').toBeVisible({ timeout: 8_000 });
  await synBadge.click();
  await expect(panel.or(page.locator('[role="dialog"], .glass-popover').last()), '语法错行号必须精确为行 5').toContainText(/行\s*5\b/);

  // (b) 第 8 行组件渲染抛错 + 「发给 AI」回填原始源码 ±3 行带 > 标记
  await selectArtifactByText(page, /RuntimeErrDemo/);
  const rtBadge = panel.getByTestId('preview-error-badge');
  await expect(rtBadge, '运行时渲染报错应显示 preview-error-badge').toBeVisible({ timeout: 12_000 });
  await rtBadge.click();
  const sendToAiBtn = page.getByRole('button', { name: /发给 AI|发送给 AI/ }).first();
  await expect(sendToAiBtn, '展开报错徽章弹层应显示「发给 AI」按钮').toBeVisible({ timeout: 5_000 });
  await expect(page.locator('body')).toContainText(/行\s*8\b/);
  await expect(page.locator('body')).toContainText('BOOM_LINE_8');

  await sendToAiBtn.click();
  const box = composerInput(page);
  await expect(box, '点击「发给 AI」后聚焦输入框应自动填入带第 8 行 > 标记的源码片段').toHaveValue(/BOOM_LINE_8/, { timeout: 8_000 });
  const filled = await box.inputValue();
  expect(filled, '回填文本应包含精确行 8 的 > 标记源码行').toMatch(/^>.*BOOM_LINE_8/m);
  expect(filled, '回填文本应包含原始源码上下文行').toContain('const extra = v + 1;');

  // (c) 缺失外部包 axios
  await selectArtifactByText(page, /MissingAxiosDemo/);
  await expect(panel.getByTestId('jsx-sandbox-error'), '导入不支持外部包应展示 jsx-sandbox-error').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('jsx-sandbox-error')).toContainText('axios');
  expect(externalReqs, '遇到缺失外部包时绝不得请求公网 CDN').toEqual([]);
});

// ===========================================================================
// U-12 [§3.3 边界保护] JSX 超体积（>256 KiB）拒编译与 3000ms 看门狗超时一键中止
// ===========================================================================
test('U-12 [§3.3] JSX 超过 256 KiB 拒绝编译可看源码；超过 3000ms 看门狗触发一键中止', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u12');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U12-LIMITS' });

  const hugeJsx = [
    '// HugeJsxDemo',
    `const BIG_DATA = "${'X'.repeat(270 * 1024)}";`,
    'export default function HugeJsxDemo() {',
    '  return <div>{BIG_DATA.length}</div>;',
    '}',
  ].join('\n');

  const slowJsx = [
    '// SlowInitDemo',
    'const __deadline = Date.now() + 4200;',
    'while (Date.now() < __deadline) {}',
    'export default function SlowInitDemo() {',
    '  return <div>SLOW_DONE</div>;',
    '}',
  ].join('\n');

  b.addUser('R303-U12-LIMITS 产出超体积与超时阻塞两个 JSX 组件');
  b.addAssistantText([
    '```jsx',
    hugeJsx,
    '```',
    '',
    '```jsx',
    slowJsx,
    '```',
  ].join('\n'));
  const s = b.flush();

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  // 1) 超 256 KiB
  await selectArtifactByText(page, /HugeJsxDemo/);
  await expect(panel.getByTestId('jsx-sandbox-error'), '超 256 KiB 源码应展示超限错误提示').toBeVisible({ timeout: 10_000 });
  await expect(panel.getByTestId('jsx-sandbox-frame'), '超限源码不得挂载在线转译 iframe').toHaveCount(0);
  await page.getByTestId('artifact-mode-code').click();
  await expect(page.getByTestId('artifact-body-scroll')).toContainText('HugeJsxDemo');

  // 2) 看门狗 3000ms 超时与一键中止
  await page.getByTestId('artifact-mode-preview').click();
  await selectArtifactByText(page, /SlowInitDemo/);
  const abortBtn = panel.getByTestId('jsx-sandbox-abort-btn');
  await expect(abortBtn, '超过 3000ms 未就绪应展示 jsx-sandbox-abort-btn').toBeVisible({ timeout: 15_000 });
  await abortBtn.click();
  await expect(panel.getByTestId('jsx-sandbox-frame'), '点击一键中止后须立即卸载 iframe').toHaveCount(0, { timeout: 8_000 });
  await expect(page.getByTestId('artifact-body-scroll'), '点击一键中止后应切回源码态').toContainText('SlowInitDemo');
});

// ===========================================================================
// U-13 [B-14(a)] 流式未闭合 JSX 默认源码态无误报，后半段出标题闭合后平滑接管选中态
// ===========================================================================
test('U-13 [B-14(a)] 流式未闭合 JSX 不刷半截报错，闭合落盘后无缝接管渲染与抽屉选中态', async ({ page }) => {
  const { homeDir, fakeCtlDir } = envPaths();
  expect(fakeCtlDir, '缺少 R303_FAKE_CTL_DIR').toBeTruthy();

  const wsPath = uniqueWs('u13');
  const b = createSessionBuilder({ homeDir, wsPath, label: 'R303-U13-STREAM' });
  b.addUser('R303-U13-STREAM 种子问候');
  b.addAssistantText('准备就绪，等待流式生成 JSX。');
  const s = b.flush();

  const gateFile = path.join(fakeCtlDir, `u13-gate-${Date.now()}.flag`);
  const statusFile = path.join(fakeCtlDir, `u13-status-${Date.now()}.json`);
  try { fs.unlinkSync(gateFile); } catch {}
  try { fs.unlinkSync(statusFile); } catch {}

  fs.mkdirSync(fakeCtlDir, { recursive: true });
  fs.writeFileSync(path.join(fakeCtlDir, 'stream-scenario.json'), JSON.stringify({
    part1: '流式组件生成中：\n\n```jsx\nexport default function () {\n  const stage = "PART1_HALFWAY";\n  return <section data-testid="live-jsx-box"><span>半截状态</span>',
    part2: '<h2>流式后半段标题</h2></section>;\n}\n```\n生成完毕。',
    gateFile,
    statusFile,
    gateTimeoutMs: 20_000,
  }));

  await openApp(page);
  await openSeededSession(page, s);
  const panel = await openArtifactsDrawer(page);

  // 发送一条消息触发真实后端 -> fake-claude 流式输出
  const input = composerInput(page);
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.fill('请流式输出一个 JSX 演示组件');
  await input.press('Enter');

  // 等待第 1 阶段（未闭合 JSX 代码块）送达前端
  await expect.poll(() => {
    try { return JSON.parse(fs.readFileSync(statusFile, 'utf8')).stage; } catch { return ''; }
  }, { timeout: 15_000, message: 'fake-claude 应发送完 part1 未闭合片段' }).toBe('part1_sent');

  await expect(page.locator('[data-cgui="message-list"]')).toContainText('PART1_HALFWAY', { timeout: 10_000 });
  // 未闭合草稿态不得向报错徽章刷半截语法错
  await expect(page.getByTestId('preview-error-badge'), '流式未闭合 JSX 不得触发半截语法错误徽章').toHaveCount(0);

  // 若抽屉在流式期间已展示该临时槽位条目，点击选中它以验证闭合后自动接管选中态不丢选
  let selectedDuringStream = false;
  const streamingItem = panel.locator('[data-testid^="artifact-item-"]').first();
  if (await streamingItem.isVisible().catch(() => false)) {
    await streamingItem.click();
    selectedDuringStream = true;
  }

  // 放行第 2 阶段（后半段出现标题并闭合落盘）
  fs.writeFileSync(gateFile, 'go\n');
  await expect.poll(() => {
    try { return JSON.parse(fs.readFileSync(statusFile, 'utf8')).stage; } catch { return ''; }
  }, { timeout: 15_000, message: 'fake-claude 应完成 part2 并结束回合' }).toBe('done');

  // 闭合落盘后：若流式期间已选中则不得丢选（无需重新点击即自动渲染）；否则选中新条目验证渲染
  const finalItem = panel.locator('[data-testid^="artifact-item-"]').first();
  await expect(finalItem, '闭合落盘后抽屉应存在该 JSX 制品').toBeVisible({ timeout: 15_000 });
  if (!selectedDuringStream) {
    await finalItem.click();
  }

  await expect(panel.getByTestId('jsx-sandbox-frame'), '闭合落盘后应无缝接管并渲染 jsx-sandbox-frame').toBeVisible({ timeout: 15_000 });
  await expect(panel.getByTestId('jsx-sandbox-error')).toHaveCount(0);
  await expect(panel.getByTestId('preview-error-badge')).toHaveCount(0);
  const fl = panel.frameLocator('[data-testid="jsx-sandbox-frame"]');
  await expect(fl.getByTestId('live-jsx-box')).toContainText('流式后半段标题', { timeout: 10_000 });
});

// ===========================================================================
// U-14 [B-14(b)(c)] 内联 10 个 JSX 块并发配额（<=4）隔离 + html/svg/mermaid/cgui-ui 零回归
// ===========================================================================
test('U-14 [B-14(b)(c)] 10 个内联 JSX 限 4 实例配额（不挤占抽屉主预览）与 html/svg/mermaid/cgui-ui 零回归', async ({ page }) => {
  const { homeDir } = envPaths();
  const wsPath = uniqueWs('u14');

  // 会话 A：10 个内联 JSX 代码块
  const bQuota = createSessionBuilder({ homeDir, wsPath, label: 'R303-U14-QUOTA' });
  bQuota.addUser('R303-U14-QUOTA 输出 10 个内联 JSX 组件');
  const blocks = [];
  for (let i = 1; i <= 10; i += 1) {
    blocks.push([
      `### 内联组件 #${i}`,
      '',
      '分隔段落，确保不同组件分布在不同视口高度。'.repeat(3),
      '',
      '```jsx',
      `// InlineCard${i}`,
      `export default function InlineCard${i}() {`,
      `  return <div data-testid="card-${i}">INLINE_CARD_${i}</div>;`,
      '}',
      '```',
    ].join('\n'));
  }
  bQuota.addAssistantText(blocks.join('\n\n'));
  const sQuota = bQuota.flush();

  // 会话 B：既有 html / svg / mermaid / cgui-ui 回归
  const bReg = createSessionBuilder({ homeDir, wsPath, label: 'R303-U14-REGRESSION' });
  bReg.addUser('R303-U14-REGRESSION 渲染四类既有预览围栏');
  bReg.addAssistantText([
    '```cgui-ui',
    JSON.stringify({ items: [{ type: 'text', content: 'GENUI_REG_OK' }] }),
    '```',
    '',
    '```html',
    '<b>HTML_REG_OK</b>',
    '```',
    '',
    '```svg',
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="14" fill="#2563eb"/></svg>',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  Start --> Done',
    '```',
  ].join('\n'));
  const sReg = bReg.flush();

  await openApp(page);

  // (a) 并发配额隔离验证（如默认未展开则依次点开前 6 个内联预览按钮以真实压测 4 实例上限）
  await openSeededSession(page, sQuota);
  await page.waitForTimeout(600);

  const inlineFrames = page.locator('[data-cgui="message-list"] [data-testid="jsx-sandbox-frame"]');
  if ((await inlineFrames.count()) === 0) {
    const previewBtns = page.locator('[data-cgui="message-list"] button').filter({ hasText: /^预览$/ });
    const btnCount = Math.min(await previewBtns.count(), 6);
    for (let i = 0; i < btnCount; i += 1) {
      await previewBtns.nth(i).scrollIntoViewIfNeeded();
      await previewBtns.nth(i).click();
      await page.waitForTimeout(120);
    }
  }
  const inlineCount = await inlineFrames.count();
  expect(inlineCount, '消息流内应至少成功挂载 1 个内联 JSX 沙箱实例').toBeGreaterThanOrEqual(1);
  expect(inlineCount, `消息流内同时挂载的内联 JSX 沙箱实例不得超过 4 个，实际 ${inlineCount}`).toBeLessThanOrEqual(4);

  // 打开抽屉选中第 10 个 JSX 组件，主预览不得被内联配额挤压
  const panel = await openArtifactsDrawer(page);
  await selectArtifactByText(page, /内联组件 #10|InlineCard10/);
  const drawerFrame = panel.getByTestId('jsx-sandbox-frame');
  await expect(drawerFrame, '抽屉主预览不受内联 4 实例配额限制').toBeVisible({ timeout: 15_000 });
  const dfl = panel.frameLocator('[data-testid="jsx-sandbox-frame"]');
  await expect(dfl.getByTestId('card-10')).toHaveText('INLINE_CARD_10', { timeout: 10_000 });

  // (b) 既有 html / svg / mermaid / cgui-ui 零回归
  await openSeededSession(page, sReg);
  await expect(page.getByTestId('genui-block'), 'cgui-ui 围栏应正常就地渲染').toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('genui-block')).toContainText('GENUI_REG_OK');

  // 抽屉内应聚合 html / svg / mermaid 三项可预览制品并能逐项切换查看无报错
  await openArtifactsDrawer(page);
  await page.getByTestId('artifacts-filter-preview').click();
  const regItems = panel.getByTestId('artifact-list').locator('[data-testid^="artifact-item-"]');
  await expect(regItems).toHaveCount(3, { timeout: 10_000 });
  for (let i = 0; i < 3; i += 1) {
    await regItems.nth(i).click();
    await page.waitForTimeout(250);
    await expect(panel.getByTestId('preview-error-badge')).toHaveCount(0);
  }
});
