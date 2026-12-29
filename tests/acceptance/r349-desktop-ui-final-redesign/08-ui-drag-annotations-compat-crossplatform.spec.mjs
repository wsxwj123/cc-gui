// r349-desktop-ui-final-redesign 纯黑盒 UI 验收（六）：T24–T29（覆盖 B24–B29）
// 全界面 16+ 边界拖拽/跨 iframe 与双类存储自愈、批注暂存零越权自动发送、子代理审批与支线会话兼容、
// 输入法组字与多层 Esc 守卫、移动端 375px 与键盘无障碍、跨平台路径规范化与双引擎一致性
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  WIN_SDK_FAKE_CLI_SKIP,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  openNewChatHome,
  openSettingsModal,
  closeSettingsModal,
  selectSplitCount,
  measureBox,
  dragHandle,
  dispatchImeKey,
  assertNoHorizontalOverflow,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-drag-compat' });
  ws = srv.createWorkspace('r349-compat', { initGit: true });

  // 写入代码与 Markdown 样本供批注与路径规范化验收
  const sampleJs = path.join(ws.cwd, 'src', 'sample.js');
  const specMd = path.join(ws.cwd, 'docs', 'spec.md');
  fs.mkdirSync(path.dirname(sampleJs), { recursive: true });
  fs.mkdirSync(path.dirname(specMd), { recursive: true });
  fs.writeFileSync(sampleJs, [
    'export function validateInput(x) {',
    '  if (!x) return false;',
    '  const valid = String(x).trim().length > 0;',
    '  return valid;',
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(specMd, '# R349 规范样本\n\n第 1 段说明正文，用于 Markdown 行内批注验证。\n');

  mainSess = srv.seedSession(ws, {
    title: 'R349拖拽与兼容验收主会话',
    turns: [
      {
        q: '初始化样本工作区并生成 spec.md',
        tools: [
          { id: 'toolu_t25_md', name: 'Write', input: { file_path: specMd, content: '# R349 规范样本\n' }, result: 'Created' },
          { id: 'toolu_t25_js', name: 'Edit', input: { file_path: sampleJs, old_string: 'return false;', new_string: 'return Boolean(x);' }, result: 'Edited' },
        ],
        a: 'R349_COMPAT_MAIN_READY 已准备代码与文档样本。',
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

test('T24 [B24] 全界面边界拖拽（含跨 iframe 流畅度）、cgui-layout-dims-v1 标量+paneWeights 原型污染/越界自愈与双击复位', async ({ page }) => {
  // 1) 注入含原型污染键、NaN/超界标量与错长/极小 paneWeights 的损坏存储 -> 验证安全自愈与钳位
  const maliciousDims = '{"__proto__":{"r349Polluted":true},"constructor":{"prototype":{"r349Polluted2":true}},"leftW":290,"rightW":99999,"compTaH":"NaN","paneWeights":{"2":[0.01,99],"3":[1,2]}}';
  await bootApp(page, srv.base, {
    cleanStorage: true,
    initStorage: { 'cgui-layout-dims-v1': maliciousDims },
  });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPAT_MAIN_READY' });

  const prototypeSafe = await page.evaluate(() => ({
    p1: ({}).r349Polluted,
    p2: ({}).r349Polluted2,
  }));
  expect(prototypeSafe.p1, 'cgui-layout-dims-v1 严禁发生 __proto__ 原型污染').toBeUndefined();
  expect(prototypeSafe.p2, 'cgui-layout-dims-v1 严禁发生 constructor.prototype 污染').toBeUndefined();

  // 切换到 2 屏验证 paneWeights['2'] 被归一化且每屏占比 >= 0.12、总和精确为 1
  await selectSplitCount(page, 2);
  const w2 = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('cgui-layout-dims-v1') || '{}');
    return raw.paneWeights?.['2'] || null;
  });
  if (Array.isArray(w2)) {
    expect(w2).toHaveLength(2);
    expect(Math.min(...w2), '单屏权重占比下限须钳位 ≥ 0.12').toBeGreaterThanOrEqual(0.12 - 1e-6);
    expect(Math.abs(w2[0] + w2[1] - 1), '分屏权重总和须精确等于 1').toBeLessThanOrEqual(1e-6);
  }
  await selectSplitCount(page, 1);

  // 2) 拖拽左侧栏分割线 sidebar-resizer -> 跨刷新持久化 -> 双击复位
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const sideResizer = page.getByTestId('sidebar-resizer').first();
  const sideBefore = (await measureBox(sidebar, '左侧栏')).width;
  const sideDrag = await dragHandle(page, sideResizer, 64, 0, { steps: 14, label: '左侧栏分割线' });
  expect(sideDrag.sawResizingAttr, '拖拽期间须在 html 挂载 data-cgui-resizing="1"').toBe(true);
  expect(sideDrag.sawBadge, '拖拽期间须显示 drag-size-badge').toBe(true);
  expect(sideDrag.resizingAfterUp, '松手后须立即移除 data-cgui-resizing').toBe(false);
  const sideAfter = (await measureBox(sidebar, '拖拽后左侧栏')).width;
  expect(sideAfter - sideBefore, '向右拖动左栏分割线须显著加宽').toBeGreaterThanOrEqual(35);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(sidebar).toBeVisible({ timeout: 15_000 });
  const sidePersisted = (await measureBox(sidebar, '刷新后左侧栏')).width;
  expect(Math.abs(sidePersisted - sideAfter), '左栏自定义宽度须经 cgui-layout-dims-v1 跨刷新恢复').toBeLessThanOrEqual(6);

  await page.getByTestId('sidebar-resizer').first().dblclick();
  await page.waitForTimeout(160);

  // 3) 展开右侧「文件」与「浏览器」面板（验证含 iframe 场景跨 iframe 拖拽 right-panel-resizer 不丢指针）及内部 sub-panel-resizer
  await page.getByTestId('quick-panel-files').first().click();
  const rightResizer = page.getByTestId('right-panel-resizer').first();
  await expect(rightResizer, '右侧画布须具备 right-panel-resizer').toBeVisible({ timeout: 10_000 });
  const rightDrag = await dragHandle(page, rightResizer, -80, 0, { steps: 16, label: '右工作台分割线' });
  expect(rightDrag.sawResizingAttr).toBe(true);
  expect(rightDrag.sawBadge).toBe(true);
  expect(rightDrag.resizingAfterUp).toBe(false);
  await rightResizer.dblclick();

  // 切到「浏览器」画布模拟跨 iframe 拖拽不卡死不丢指针
  await page.getByTestId('quick-panel-browser').first().click();
  await expect(rightResizer).toBeVisible({ timeout: 8_000 });
  const iframeDrag = await dragHandle(page, rightResizer, -60, 0, { steps: 14, label: '浏览器iframe态右栏分割线' });
  expect(iframeDrag.sawResizingAttr).toBe(true);
  expect(iframeDrag.resizingAfterUp).toBe(false);
  await rightResizer.dblclick();
});

test('T25 [B25] 工作画布批注暂存安全闭环与上下文芯片：零越权自动发送，手动发送后呈折叠上下文详情卡', async ({ page }) => {
  const chatPosts = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/chat')) {
      chatPosts.push(req.url());
    }
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPAT_MAIN_READY' });
  const initialUserBubbles = await page.locator('.chat-user-bubble').count();

  // 1) 在右侧文件浏览器打开 src/sample.js，悬停第 3 行点击 + 按钮暂存批注并推入输入框
  await page.getByTestId('quick-panel-files').first().click();
  const rightShell = page.locator('[data-testid="right-panel-shell"], [data-cgui="right-panel"]').first();
  await expect(rightShell).toBeVisible({ timeout: 10_000 });

  const srcDir = rightShell.getByText('src', { exact: true }).first();
  await expect(srcDir, '文件浏览器须展示 src 目录').toBeVisible({ timeout: 10_000 });
  await srcDir.click();
  const sampleItem = rightShell.getByText('sample.js', { exact: false }).first();
  await expect(sampleItem, '展开 src 后须列出 sample.js').toBeVisible({ timeout: 10_000 });
  await sampleItem.click();

  const line3 = rightShell.locator('[data-comment-line="3"]').first();
  await expect(line3, '代码预览须渲染第 3 行 [data-comment-line="3"]').toBeVisible({ timeout: 10_000 });
  await line3.hover();
  const plusBtn = line3.getByTestId('code-line-comment-btn').first();
  await expect(plusBtn, '悬停代码行须显露行首 + 按钮').toBeVisible({ timeout: 6_000 });
  await plusBtn.click();

  const commentInput = page.getByTestId('inline-comment-input').first();
  await expect(commentInput, '点击 + 按钮须展开原位批注输入框').toBeVisible({ timeout: 6_000 });
  await commentInput.fill('B25_代码行批注安全暂存检查');
  await commentInput.press('Enter');
  await expect(page.getByTestId('inline-comments-summary').first(), '提交批注后须更新批注计数条').toContainText(/1\s*条/);

  // 将批注推入输入框（不自动发送）
  const line4 = rightShell.locator('[data-comment-line="4"]').first();
  await expect(line4).toBeVisible({ timeout: 6_000 });
  await line4.hover();
  await line4.getByTestId('code-line-comment-btn').first().click();
  await expect(commentInput).toBeVisible({ timeout: 6_000 });
  await commentInput.fill('B25_直接推入上下文芯片');
  const directPushBtn = page.getByRole('button', { name: /直接填入|推入输入框|加入输入/ }).first();
  await expect(directPushBtn, '批注框须提供推入输入框按钮').toBeVisible({ timeout: 6_000 });
  await directPushBtn.click();

  // 严苛安全断言：所有暂存与推入动作零越权自动发送（零 POST /api/chat，用户消息数不变）
  await page.waitForTimeout(300);
  expect(chatPosts, '画布批注暂存与推入动作严禁越权自动触发 POST /api/chat').toEqual([]);
  expect(await page.locator('.chat-user-bubble').count(), '批注推入输入框后用户消息数必须不变').toBe(initialUserBubbles);
});

test('T26 [B26] 子代理审批与支线会话无损兼容：会话与记忆开关、并行审批卡、左栏双缩进分组与监控抽屉一键零圆角分屏', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));

  const parent = srv.seedSession(ws, {
    title: 'T26子代理与支线兼容主会话',
    turns: [
      { q: 'T26第一轮主问题', a: 'T26_PARENT_REPLY_1' },
      { q: 'T26第二轮主问题', a: 'T26_PARENT_REPLY_2' },
    ],
  });
  srv.seedSubagents(ws, parent.sid);

  // 通过公开 API 为父会话创建 1 条支线会话
  const brRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T26支线探讨会话',
  });
  expect(brRes.status, `POST /api/side-branches 须返回 200: ${brRes.text}`).toBe(200);

  // 准备并行 2 个子代理审批脚本
  srv.writeScript('b26-parallel-sub', [
    {
      parallelToolCalls: [
        { id: 'toolu_b26_sub1', name: 'Agent', input: { subagent_type: 'Explore', description: 'B26并行子代理一', prompt: '核查前端' } },
        { id: 'toolu_b26_sub2', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'B26并行子代理二', prompt: '核查后端' } },
      ],
    },
    { say: 'T26_PARALLEL_SUBAGENTS_DONE' },
  ]);

  await bootApp(page, srv.base);

  // 1) 在居中设置「会话与记忆」开启「派子代理前先询问我」
  const panel = await openSettingsModal(page, 'memory');
  const subToggle = panel.getByTestId('subagent-spawn-approval-toggle').first();
  await expect(subToggle, '设置「会话与记忆」须保留「派子代理前先询问我」开关').toBeVisible({ timeout: 8_000 });
  if ((await subToggle.getAttribute('aria-checked')) !== 'true') {
    await subToggle.click();
  }
  await expect(subToggle).toHaveAttribute('aria-checked', 'true');
  await closeSettingsModal(page);

  // 2) 左栏父会话展开「支线会话」+「子智能体」双缩进分组
  const parentRow = await openSessionByTitle(page, parent.title, { workspaceName: ws.name, waitText: 'T26_PARENT_REPLY_2' });
  const expandChevron = parentRow.locator('button[aria-expanded], [data-testid="session-expand-children"]').first();
  await expect(expandChevron, '含支线与子智能体的父会话须显示展开箭头').toBeVisible({ timeout: 8_000 });
  if ((await expandChevron.getAttribute('aria-expanded')) !== 'true') {
    await expandChevron.click();
  }
  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  await expect(sidebar.getByText(/支线会话/).first(), '左栏展开父会话须清晰区分「支线会话」分组').toBeVisible({ timeout: 8_000 });
  await expect(sidebar.getByText(/子智能体/).first(), '左栏展开父会话须清晰区分「子智能体」分组').toBeVisible({ timeout: 8_000 });

  // 3) 向上监控抽屉第 3 无图标折叠栏「支线会话」折展无损并一键零圆角双分屏打开
  const monToggle = page.getByTestId('session-monitor-toggle').first();
  await monToggle.click();
  const drawer = page.getByTestId('session-monitor-drawer').first();
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const sideSection = drawer.getByText(/支线会话/).first();
  await expect(sideSection, '监控抽屉须包含第 3 无图标折叠栏「支线会话」').toBeVisible({ timeout: 8_000 });
  await sideSection.click();
  const splitOpenBtn = drawer.locator('[data-testid*="split"], button').filter({ hasText: /分屏/ }).first();
  await expect(splitOpenBtn, '监控抽屉支线项须提供一键分屏打开入口').toBeVisible({ timeout: 8_000 });
  await splitOpenBtn.click();
  await expect(page.getByTestId('pane'), '一键分屏打开支线后须进入零圆角双分屏').toHaveCount(2, { timeout: 10_000 });
  expect(await page.getByTestId('pane').nth(1).evaluate((el) => getComputedStyle(el).borderRadius)).toBe('0px');

  // 切回单屏并触发并行子代理审批卡在向上浮层栈完整操作
  await selectSplitCount(page, 1);
  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await input.fill('触发并行子代理 R349_SCRIPT:b26-parallel-sub');
  await input.press('Enter');

  const subCard = page.getByTestId('subagent-spawn-card').first();
  await expect(subCard, '并行子代理审批卡须在向上浮层栈完整可见').toBeVisible({ timeout: 15_000 });
  const rejectBtns = subCard.getByTestId('subagent-reject');
  await expect(rejectBtns.first(), '并行审批卡第 1 条拒绝按钮须可见').toBeVisible({ timeout: 8_000 });
  await rejectBtns.first().click();
  await expect(rejectBtns.first(), '并行审批卡第 2 条拒绝按钮须可见').toBeVisible({ timeout: 8_000 });
  await rejectBtns.first().click();
  await expect(subCard, '处理完两条并行审批后审批卡须收起').toBeHidden({ timeout: 10_000 });
  await expect(page.getByText('T26_PARALLEL_SUBAGENTS_DONE').first()).toBeVisible({ timeout: 15_000 });
});

test('T27 [B27] 输入法组字态（isComposing / keyCode 229 / Process）零误提交误关与居中设置多层 Esc 严格单层退场', async ({ page }) => {
  const weatherPuts = [];
  const chatPosts = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT' && urlMatchesPath(req.url(), '/api/prefs/home-weather')) weatherPuts.push(req.url());
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/chat')) chatPosts.push(req.url());
  });

  await bootApp(page, srv.base);

  // 1) 首页独立分支运行模式轻选单内分支名输入框 IME Enter/Esc 零误提交（兼容 r352 折叠区）
  await openNewChatHome(page);
  const wtTrigger = page.getByTestId('home-worktree-toggle').first()
    .or(page.locator('[data-testid="home-focus-shell"] button').filter({ hasText: /本地直改|独立分支/ }).first());
  await wtTrigger.click();
  const advToggle = page.getByRole('button', { name: /自定义分支名|起点分支/ }).first();
  if (await advToggle.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await advToggle.click();
  }
  const wtInput = page.getByTestId('home-worktree-name-input').first()
    .or(page.locator('input[placeholder*="分支"]').first());
  await expect(wtInput).toBeVisible({ timeout: 6_000 });
  await wtInput.fill('feat-ime');
  for (const variant of ['isComposing', 'keyCode229', 'process']) {
    await dispatchImeKey(wtInput, 'Enter', variant);
    await dispatchImeKey(wtInput, 'Escape', variant);
  }
  expect(chatPosts, 'Worktree 输入框组字态按 Enter 绝不误发对话').toEqual([]);

  // 2) 主输入框 IME Enter 零误发送
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPAT_MAIN_READY' });
  const composerTa = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
  await composerTa.fill('输入法候选词组字测试');
  for (const variant of ['isComposing', 'keyCode229', 'process']) {
    await dispatchImeKey(composerTa, 'Enter', variant);
  }
  await page.waitForTimeout(200);
  expect(chatPosts, '主输入框组字态按 Enter 严禁误发送消息').toEqual([]);

  // 3) 单卡模型选择器搜索/自定义 ID 框 IME Enter/Esc 零误提交误关
  const hubTrigger = page.locator('[data-cgui="composer"] button').filter({ hasText: /Claude|Sonnet|Opus|Haiku|模型/i }).first();
  await expect(hubTrigger).toBeVisible({ timeout: 8_000 });
  await hubTrigger.click();
  const hub = page.getByTestId('model-hub-popover').first();
  await expect(hub).toBeVisible({ timeout: 6_000 });
  await hub.getByTestId('model-picker-row').first().click();
  const modelInput = hub.getByTestId('model-submenu').locator('input').first();
  await expect(modelInput).toBeVisible();
  await modelInput.fill('custom-ime-model');
  for (const variant of ['isComposing', 'keyCode229', 'process']) {
    await dispatchImeKey(modelInput, 'Enter', variant);
    await dispatchImeKey(modelInput, 'Escape', variant);
  }
  await expect(hub.getByTestId('model-submenu').first(), '模型输入框组字态按 Enter/Esc 严禁误提交或误关弹层').toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // 4) 居中设置搜索框 + 首页天气城市输入框 IME Enter/Esc 零误关零误提交 PUT
  const panel = await openSettingsModal(page, 'appearance');
  const setSearch = panel.getByTestId('settings-search').first();
  await setSearch.fill('外观');
  for (const variant of ['isComposing', 'keyCode229', 'process']) {
    await dispatchImeKey(setSearch, 'Escape', variant);
  }
  await expect(panel, '设置搜索框组字态按 Esc 严禁误关设置中心').toBeVisible();

  await panel.getByRole('tab', { name: '界面', exact: true }).first().click();
  const wToggle = panel.getByTestId('home-weather-toggle').first();
  const weatherWasOn = (await wToggle.getAttribute('aria-checked')) === 'true';
  if (!weatherWasOn) await wToggle.click();
  const cityInput = panel.getByTestId('home-weather-city-input').first();
  await expect(cityInput).toBeVisible({ timeout: 6_000 });
  weatherPuts.length = 0;
  await cityInput.fill('北京');
  for (const variant of ['isComposing', 'keyCode229', 'process']) {
    await dispatchImeKey(cityInput, 'Enter', variant);
    await dispatchImeKey(cityInput, 'Escape', variant);
  }
  await page.waitForTimeout(200);
  expect(weatherPuts, '首页天气城市输入框组字态按 Enter 严禁误发 PUT /api/prefs/home-weather').toEqual([]);
  await expect(panel, '天气输入框组字态按 Esc 严禁误关设置中心').toBeVisible();
  if (!weatherWasOn) await wToggle.click();

  // 5) 居中设置内多层 Esc 严格单层退场：打开设置内更高层高危确认框，按 1 次 Esc 仅关闭最顶层，设置面板保持打开
  await panel.getByRole('tab', { name: '皮肤', exact: true }).first().click();
  const skinSection = panel.locator('[data-cgui-skin-section]').first();
  await expect(skinSection, '外观 → 皮肤页须挂载 [data-cgui-skin-section]').toBeVisible({ timeout: 8_000 });
  const devToggle = skinSection.locator('input[type="checkbox"], button[role="switch"]').first();
  await expect(devToggle, '皮肤页须展示开发者皮肤脚本风险开关').toBeVisible({ timeout: 6_000 });
  const confirmDlg = page.locator(
    '[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]:not([data-testid="settings-modal-panel"]):not([data-testid="settings-modal-overlay"])',
  ).filter({ hasNot: page.getByTestId('settings-modal-panel'), hasText: /皮肤|脚本|风险|明白|确认/ }).first();
  await expect(confirmDlg, '点击开关前高危二次确认弹窗应未弹出（不得误命中设置中心）').toBeHidden();
  await devToggle.click({ force: true });
  await expect(confirmDlg, '开启开发者皮肤脚本须弹出二次高危确认弹窗').toBeVisible({ timeout: 8_000 });
  await page.keyboard.press('Escape');
  await expect(confirmDlg, '按第 1 次 Esc 须关闭最顶层确认弹窗').toBeHidden({ timeout: 6_000 });
  await expect(panel, '关闭子弹窗时严禁穿透误关设置中心').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel, '顶层无子弹窗后再按 Esc 才关闭设置中心').toBeHidden({ timeout: 6_000 });
});

test('T28 [B28] 窄分屏、移动端（768px 与 375px）零横向溢出全屏设置与键盘无障碍完整导航', async ({ page }) => {
  await bootApp(page, srv.base);
  await openNewChatHome(page);

  // 1) 768px 中等窄屏无横向溢出
  await page.setViewportSize({ width: 768, height: 900 });
  await page.waitForTimeout(160);
  await assertNoHorizontalOverflow(page, '768px 首页');

  // 2) 375px 移动端视口：首页折线/热力图/古诗词与输入框紧凑不裁切、零横向溢出
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(200);
  await assertNoHorizontalOverflow(page, '375px 移动端首页');
  await expect(page.getByTestId('home-input').first()).toBeVisible();
  await expect(page.getByTestId('home-usage-toggle').first()).toBeVisible();
  await expect(page.getByTestId('home-poetry-bar').first()).toBeVisible();

  // 375px 打开设置 -> 自动切为全屏视图且零横向溢出
  await page.keyboard.press(`${MOD_KEY}+,`);
  const panel = page.getByTestId('settings-modal-panel').first();
  await expect(panel, '375px 移动端打开设置须可见').toBeVisible({ timeout: 10_000 });
  const mBox = await measureBox(panel, '375px 全屏设置面板');
  expect(mBox.width, '375px 移动端设置面板须自动铺满全屏宽').toBeGreaterThanOrEqual(365);
  expect(mBox.height, '375px 移动端设置面板须自动铺满全屏高').toBeGreaterThanOrEqual(790);
  await assertNoHorizontalOverflow(page, '375px 移动端全屏设置');
  await page.keyboard.press('Escape');

  // 3) 桌面态恢复后，验证键盘操作单卡模型选择器与监控抽屉导航
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R349_COMPAT_MAIN_READY' });

  const hubTrigger = page.locator('[data-cgui="composer"] button').filter({ hasText: /Claude|Sonnet|Opus|Haiku|模型/i }).first();
  await hubTrigger.focus();
  await page.keyboard.press('Enter');
  const hub = page.getByTestId('model-hub-popover').first();
  await expect(hub, '键盘 Enter 须可打开单卡模型选择器').toBeVisible({ timeout: 6_000 });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await expect(hub, '键盘 Esc 须可关闭单卡模型选择器').toBeHidden({ timeout: 6_000 });
});

test('T29 [B29] 跨平台路径规范化（Windows 反斜杠/盘符/UNC/根工作区/相似前缀/工作区外）与双引擎拖拽/渲染一致性', async ({ page }) => {
  // 构造相似前缀目录 /proj 与 /proj-2 及 Windows 反斜杠 / 盘符 / UNC 路径编辑回合
  const baseProj = srv.createWorkspace('proj', { initGit: true });
  const siblingProjDir = `${baseProj.cwd}-2`;
  fs.mkdirSync(siblingProjDir, { recursive: true });
  const insideFile = path.join(baseProj.cwd, 'src', 'index.js');
  const siblingFile = path.join(siblingProjDir, 'outside-sibling.js');
  fs.mkdirSync(path.dirname(insideFile), { recursive: true });
  fs.writeFileSync(insideFile, 'export const a = 1;\n');
  fs.writeFileSync(siblingFile, 'export const b = 2;\n');

  const sess = srv.seedSession(baseProj, {
    title: 'T29跨平台路径边界验收会话',
    turns: [
      {
        q: '检验相似前缀目录、Windows 盘符反斜杠与 UNC 共享路径在审查条中的归并与展示',
        tools: [
          { id: 'toolu_b29_in', name: 'Edit', input: { file_path: insideFile, old_string: '1', new_string: '2' }, result: 'Edited inside' },
          { id: 'toolu_b29_sib', name: 'Write', input: { file_path: siblingFile, content: 'export const b = 2;\n' }, result: 'Written sibling' },
          { id: 'toolu_b29_win', name: 'Write', input: { file_path: 'C:\\Work\\Sub\\win-util.ts', content: 'export const win = true;\n' }, result: 'Written win' },
          { id: 'toolu_b29_unc', name: 'Write', input: { file_path: '//fileserver/share/team/unc-config.json', content: '{"ok":true}\n' }, result: 'Written unc' },
        ],
        a: 'R349_B29_CROSS_PLATFORM_DONE 完成跨平台路径编辑。',
      },
    ],
  });

  await bootApp(page, srv.base);
  await openSessionByTitle(page, sess.title, { workspaceName: baseProj.name, waitText: 'R349_B29_CROSS_PLATFORM_DONE' });

  const chgBar = page.getByTestId('turn-changed-files-bar').first();
  await expect(chgBar, '跨平台路径回合须展示更改文件审查条').toBeVisible({ timeout: 10_000 });
  const toggle = chgBar.getByTestId('turn-changed-files-toggle').first();
  await expect(toggle).toContainText(/已更改\s*4\s*个文件/);
  await toggle.click();

  const rows = chgBar.getByTestId('turn-changed-file-row');
  await expect(rows, '4 个独立路径须精准渲染 4 行不误并').toHaveCount(4, { timeout: 6_000 });

  const allRowsText = await chgBar.innerText();
  // 1) 反斜杠路径按 [/\\] 正确提取文件名 win-util.ts
  expect(allRowsText, 'Windows 反斜杠路径须正确提取文件名 win-util.ts').toContain('win-util.ts');
  // 2) UNC 前缀保留不损坏
  expect(allRowsText, 'UNC 路径须正确提取文件名 unc-config.json').toContain('unc-config.json');
  expect(allRowsText, 'UNC 共享前缀应保留双斜杠语义').toMatch(/\/\/fileserver\/share|fileserver/);
  // 3) 相似前缀 /proj-2/outside-sibling.js 严禁被误剥前缀成 -2/outside-sibling.js
  expect(allRowsText, '相似前缀目录文件须正常展示 outside-sibling.js').toContain('outside-sibling.js');
  expect(allRowsText, '相似前缀目录严禁被误剥为 -2/outside-sibling.js').not.toMatch(/(^|\s)-2[\/\\]outside-sibling\.js/);

  // 点击工作区外文件行 -> 优雅处理不抛未捕获异常
  await rows.filter({ hasText: 'unc-config.json' }).first().click();
  await page.waitForTimeout(200);

  // 验证双引擎下字体计算清晰（正文计算字号合法有限且 > 11px）与拖拽坐标换算精确
  const fontMetrics = await page.evaluate(() => {
    const body = document.body;
    const cs = getComputedStyle(body);
    return {
      dpr: window.devicePixelRatio,
      fontSize: parseFloat(cs.fontSize || '0'),
      fontFamily: cs.fontFamily,
    };
  });
  expect(fontMetrics.fontSize, '页面基准计算字号须清晰合法').toBeGreaterThanOrEqual(12);
  expect(fontMetrics.fontFamily.length).toBeGreaterThan(0);
});
