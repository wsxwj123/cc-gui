// r325-ui-flagship-1x-redesign 纯黑盒验收测试（三）：T23–T28
// 覆盖模块 9–10：输入框上方会话监控双独立折叠分组（B26–B28）、模型选择与思考强度单一复合入口（B29–B31）。
import {
  test, expect, getManifest, setFakeScenario, injectFakeTasks, completeFakeTasks,
  readFakeTaskStatus, killAllFakeClis, withTemporaryNoThinkProvider,
  openHome, openMainSession, openSessionByPattern, selectSplitCount, focusPane,
} from './helpers/ui.mjs';

test.afterEach(() => {
  killAllFakeClis();
});

async function sendPromptAndWaitReply(page, text, expectedReplyFragment) {
  const input = page.locator('[data-cgui="composer-input"], [data-cgui="composer"] textarea').last();
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.fill(text);
  await input.press('Enter');
  await expect.poll(
    () => page.locator('body').innerText(),
    { timeout: 20_000, intervals: [200], message: `应收到包含 ${expectedReplyFragment} 的回复` },
  ).toContain(expectedReplyFragment);
}

// ───────────────────────── 模块九：会话监控双独立折叠分组（B26–B28） ─────────────────────────

test('T23 [B26] 会话监控展开呈现「子智能体 / 后台任务」双独立折叠按钮、完整 ARIA 绑定与当前会话精确计数隔离', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();

  // 会话 A（SECONDARY_SID）起 1 个子智能体 + 1 个后台命令
  await openSessionByPattern(page, /R325_SECONDARY_SESSION/, { cleanStorage: true });
  setFakeScenario(m.ids.SECONDARY_SID, {
    steps: [
      { t: 'agent', toolId: 'toolu_t23_ag1', taskId: 'agt23a', description: 'T23会话A子智能体', subagentType: 'researcher' },
      { t: 'bg-bash', toolId: 'toolu_t23_bg1', taskId: 'bgt23a', command: 'npm run watch', description: 'T23会话A后台命令', output: 'T23_BG_A_LOG_LINE\n' },
    ],
    reply: 'T23_A_DONE',
  });
  await sendPromptAndWaitReply(page, 'T23A 启动监控任务', 'T23_A_DONE');

  // 会话 B（EMPTY_MON_SID）起 1 个后台命令，验证计数绝不混入会话 A
  await openSessionByPattern(page, /R325_EMPTY_SESSION/);
  setFakeScenario(m.ids.EMPTY_MON_SID, {
    steps: [
      { t: 'bg-bash', toolId: 'toolu_t23_bgb', taskId: 'bgt23b', command: 'sleep 99', description: 'T23会话B后台命令', output: 'T23_BG_B_LOG\n' },
    ],
    reply: 'T23_B_DONE',
  });
  await sendPromptAndWaitReply(page, 'T23B 启动独立后台任务', 'T23_B_DONE');

  // 切回会话 A，展开会话监控抽屉
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325_SECONDARY_SESSION' }).first().click();
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 10_000 });

  const toggle = page.locator('[data-testid="session-monitor-toggle"]').first();
  await expect(toggle, '输入框上方应呈现 [data-testid="session-monitor-toggle"]').toBeVisible({ timeout: 10_000 });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const drawer = page.locator('[data-testid="session-monitor-drawer"]');
  await expect(drawer, '点击监控入口应展开 [data-testid="session-monitor-drawer"]').toBeVisible({ timeout: 8_000 });

  const subBtn = drawer.locator('[data-testid="session-monitor-group-subagents"]');
  const bgBtn = drawer.locator('[data-testid="session-monitor-group-bgtasks"]');
  await expect(subBtn).toBeVisible();
  await expect(bgBtn).toBeVisible();
  await expect(subBtn).toContainText('子智能体');
  await expect(bgBtn).toContainText('后台任务');

  // 验证独立按钮 ARIA 绑定（aria-expanded + aria-controls 指向合法列表元素）
  for (const [btn, listTestId] of [[subBtn, 'session-monitor-subagents-list'], [bgBtn, 'session-monitor-bgtasks-list']]) {
    const tag = await btn.evaluate((el) => el.tagName);
    expect(tag, '分组折叠头须为原生 <button>').toBe('BUTTON');
    expect(['true', 'false']).toContain(await btn.getAttribute('aria-expanded'));
    const controls = await btn.getAttribute('aria-controls');
    expect(controls, '分组折叠按钮须声明 aria-controls').toBeTruthy();
    if ((await btn.getAttribute('aria-expanded')) === 'true') {
      await expect(drawer.locator(`[data-testid="${listTestId}"]`)).toHaveAttribute('id', controls);
    }
  }

  // 验证仅统计当前会话 A（1 个子智能体、1 个后台任务），不混入会话 B 的任务
  const subCount = (await drawer.locator('[data-testid="session-monitor-subagents-count"]').innerText()).trim();
  const bgCount = (await drawer.locator('[data-testid="session-monitor-bgtasks-count"]').innerText()).trim();
  expect(Number(subCount), `会话 A 子智能体计数应为 1，实测 ${subCount}`).toBe(1);
  expect(Number(bgCount), `会话 A 后台任务计数应为 1（不混入会话 B），实测 ${bgCount}`).toBe(1);
  expect(await drawer.innerText(), '会话 A 监控抽屉不得混入会话 B 任务').not.toContain('T23会话B后台命令');

  // 优雅收口本用例后台任务并收起抽屉，避免卸载页面时残留活跃连接
  await toggle.click();
  completeFakeTasks(m.ids.SECONDARY_SID);
  completeFakeTasks(m.ids.EMPTY_MON_SID);
  await page.waitForTimeout(150);
});

test('T24 [B27] 会话监控状态机：双空提示、智能默认、手折互不干扰、重开记忆、1s 刷新不重置、0->1 自展与切会话重置', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();

  // 1) 双空会话：两折叠按钮可见且计数 0，呈现温和提示 [data-testid="session-monitor-empty-hint"]
  await openSessionByPattern(page, /R325_EMPTY_SESSION/, { cleanStorage: true });
  const toggle = page.locator('[data-testid="session-monitor-toggle"]').first();
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  await toggle.click();
  const drawer = page.locator('[data-testid="session-monitor-drawer"]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-testid="session-monitor-group-subagents"]')).toBeVisible();
  await expect(drawer.locator('[data-testid="session-monitor-group-bgtasks"]')).toBeVisible();
  expect((await drawer.locator('[data-testid="session-monitor-subagents-count"]').innerText()).trim()).toBe('0');
  expect((await drawer.locator('[data-testid="session-monitor-bgtasks-count"]').innerText()).trim()).toBe('0');
  await expect(drawer.locator('[data-testid="session-monitor-empty-hint"]'), '双空态应显示温和提示').toBeVisible();
  await toggle.click();

  // 2) 仅有子智能体、无后台任务的会话：智能默认「子智能体」展开、「后台任务」收起
  await openSessionByPattern(page, /R325_SUB_ONLY_SESSION/);
  await toggle.click();
  await expect(drawer).toBeVisible();
  const subBtn = drawer.locator('[data-testid="session-monitor-group-subagents"]');
  const bgBtn = drawer.locator('[data-testid="session-monitor-group-bgtasks"]');
  await expect(subBtn, '仅有子智能体时首次打开默认展开子智能体分组').toHaveAttribute('aria-expanded', 'true');
  await expect(bgBtn, '无后台任务时首次打开默认收起后台任务分组').toHaveAttribute('aria-expanded', 'false');

  // 3) 手动折叠「子智能体」不影响「后台任务」，同会话关闭再重开保持记忆，跨 1s 计时刷新不重置
  await subBtn.click();
  await expect(subBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(bgBtn).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(drawer).toBeHidden();
  await toggle.click();
  await expect(drawer).toBeVisible();
  await expect(subBtn, '同会话关闭再重开抽屉应记住手动折叠状态').toHaveAttribute('aria-expanded', 'false');

  await page.waitForTimeout(1400);
  await expect(subBtn, '1s 计时刷新期间不得重置用户手动折叠态').toHaveAttribute('aria-expanded', 'false');

  // 4) 抽屉打开期间新冒出后台任务（0 -> >0）：未手动操作过的「后台任务」自动展开；曾手动折叠的「子智能体」新任务不强行打断
  setFakeScenario(m.ids.SUB_ONLY_SID, { reply: 'T24_READY' });
  await sendPromptAndWaitReply(page, 'T24 准备注入', 'T24_READY');
  // 确认抽屉仍开且 subBtn 为用户手动收起、bgBtn 未被用户手动点过
  if (!(await drawer.isVisible().catch(() => false))) await toggle.click();
  await expect(subBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(bgBtn).toHaveAttribute('aria-expanded', 'false');

  injectFakeTasks(m.ids.SUB_ONLY_SID, [
    { t: 'bg-bash', toolId: 'toolu_t24_bg1', taskId: 'bgt24x', command: 'echo live', description: 'T24新冒出后台任务' },
    { t: 'agent', toolId: 'toolu_t24_ag2', taskId: 'agt24x', description: 'T24新冒出子智能体', subagentType: 'general-purpose' },
  ]);
  await expect(bgBtn, '未手动操作过的空组从 0 -> >0 应自动展开').toHaveAttribute('aria-expanded', 'true', { timeout: 10_000 });
  await expect(subBtn, '已被用户手动折叠的分组在新增任务时应保持收起不强行打断').toHaveAttribute('aria-expanded', 'false');

  // 5) 切换至另一会话（MAIN_SID）：按新会话任务分布独立重置默认态（MAIN_SID 有子智能体、无后台任务）
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325_MAIN_SESSION' }).first().click();
  await expect(page.locator('.markdown-content').first()).toBeVisible({ timeout: 10_000 });
  if (!(await drawer.isVisible().catch(() => false))) await toggle.click();
  await expect(drawer.locator('[data-testid="session-monitor-group-subagents"]'), '切至新会话后应重置默认态展开有任务的分组').toHaveAttribute('aria-expanded', 'true');
  await expect(drawer.locator('[data-testid="session-monitor-group-bgtasks"]'), '切至新会话后应重置默认态收起空分组').toHaveAttribute('aria-expanded', 'false');

  // 优雅收口注入的活跃任务
  completeFakeTasks(m.ids.SUB_ONLY_SID);
  await page.waitForTimeout(150);
});

test('T25 [B28] 会话监控组内操作闭环：子智能体看详情与停止、后台任务看实时日志与终止、收起抽屉不中断执行', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const m = getManifest();

  await openSessionByPattern(page, /R325_SECONDARY_SESSION/, { cleanStorage: true });
  setFakeScenario(m.ids.SECONDARY_SID, {
    steps: [
      { t: 'agent', toolId: 'toolu_t25_ag', taskId: 'agt25x', description: 'T25活跃子智能体', subagentType: 'researcher' },
      { t: 'bg-bash', toolId: 'toolu_t25_bg1', taskId: 'bgt25a', command: 'npm run dev', description: 'T25后台命令甲', output: 'T25_LIVE_OUTPUT_ALPHA\n' },
      { t: 'bg-bash', toolId: 'toolu_t25_bg2', taskId: 'bgt25b', command: 'npm run test:watch', description: 'T25后台命令乙', output: 'T25_LIVE_OUTPUT_BETA\n' },
    ],
    reply: 'T25_STARTED',
  });
  await sendPromptAndWaitReply(page, 'T25 启动三任务验证操作闭环', 'T25_STARTED');

  const toggle = page.locator('[data-testid="session-monitor-toggle"]').first();
  await toggle.click();
  const drawer = page.locator('[data-testid="session-monitor-drawer"]');
  await expect(drawer).toBeVisible();

  // 1) 子智能体组内点「详情」进入对应子代理视图，再返回母会话
  const subList = drawer.locator('[data-testid="session-monitor-subagents-list"]');
  await expect(subList).toContainText('T25活跃子智能体', { timeout: 8_000 });
  const detailBtn = subList.getByRole('button', { name: /详情|查看/ }).first();
  await expect(detailBtn).toBeVisible();
  await detailBtn.click();
  await expect(page.locator('[data-cgui="subagent-view"]')).toBeVisible({ timeout: 8_000 });
  await expect(page.locator('[data-cgui="subagent-view"]')).toContainText('R325_LIVE_SUBAGENT_DETAIL');
  await page.locator('[data-testid="subagent-breadcrumb-parent"]').click();
  await expect(page.locator('[data-cgui="subagent-view"]')).toBeHidden({ timeout: 8_000 });

  // 2) 对活跃子智能体点停止
  if (!(await drawer.isVisible().catch(() => false))) await toggle.click();
  const subStopBtn = drawer.locator('[data-testid="session-monitor-subagents-list"]').getByRole('button', { name: /停止|终止/ }).first();
  if (await subStopBtn.isVisible().catch(() => false)) {
    await subStopBtn.click();
    await expect.poll(() => readFakeTaskStatus(m.ids.SECONDARY_SID, 'agt25x'), {
      timeout: 8_000,
      message: '点击停止活跃子智能体应生效',
    }).toBe('stopped');
  }

  // 3) 后台任务组展开单条实时日志，并对任务甲点「终止」
  const bgList = drawer.locator('[data-testid="session-monitor-bgtasks-list"]');
  const bgCardA = bgList.locator('div, li').filter({ hasText: 'T25后台命令甲' })
    .filter({ has: page.getByRole('button', { name: /终止|停止/ }) }).last();
  await expect(bgCardA).toBeVisible({ timeout: 8_000 });

  const logToggle = bgCardA.getByRole('button', { name: /日志|输出|查看/ }).first();
  if (await logToggle.isVisible().catch(() => false)) {
    await logToggle.click();
    await expect(drawer, '展开实时日志应显示假 CLI 输出内容').toContainText('T25_LIVE_OUTPUT_ALPHA', { timeout: 8_000 });
    await logToggle.click();
  }

  await bgCardA.getByRole('button', { name: /终止|停止/ }).first().click();
  await expect.poll(() => readFakeTaskStatus(m.ids.SECONDARY_SID, 'bgt25a'), {
    timeout: 8_000,
    message: '点击终止后台命令甲后状态应变为 stopped',
  }).toBe('stopped');

  // 4) 点击抽屉收起按钮关闭监控，验证后台任务乙仍在运行未被中断
  await toggle.click();
  await expect(drawer).toBeHidden();
  await page.waitForTimeout(300);
  expect(readFakeTaskStatus(m.ids.SECONDARY_SID, 'bgt25b'), '关闭监控抽屉不得中断运行中的后台任务乙').toBe('running');
  completeFakeTasks(m.ids.SECONDARY_SID);
  await page.waitForTimeout(150);
});

// ───────────────────────── 模块十：合并模型选择与思考强度单一复合入口（B29–B31） ─────────────────────────

test('T26 [B29] 单一复合入口去重独立思考强度按钮、短标展示、不支持思考置灰锁定与 288px 窄窗格零溢出', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openHome(page, { cleanStorage: true });

  // 1) 首页常态：不存在独立 [data-cgui="effort-selector"]，仅唯一复合按钮 [data-cgui="model-selector"] > button
  expect(await page.locator('[data-cgui="effort-selector"]').count(), '首页常态下不应存在独立 effort-selector').toBe(0);
  const homeModelBtn = page.locator('[data-cgui="model-selector"] > button').first();
  await expect(homeModelBtn).toBeVisible();
  await expect(homeModelBtn).toHaveAttribute('aria-haspopup', 'menu');
  expect(await homeModelBtn.getAttribute('title'), '复合触发钮 title 须以「模型: 」开头').toMatch(/^模型:\s*/);

  // 2) 会话页常态：创建并激活含支持思考模型（claude-opus-4-6）与声明不支持思考模型（gpt-4o, reasoning:false）的临时自定义 Provider
  const prov = await withTemporaryNoThinkProvider();
  try {
    await openMainSession(page, { cleanStorage: true });
    expect(await page.locator('[data-cgui="effort-selector"]').count(), '会话页常态下不应存在独立 effort-selector').toBe(0);
    const modelBtn = page.locator('[data-cgui="model-selector"] > button').first();
    await expect(modelBtn).toBeVisible();
    expect(await modelBtn.getAttribute('title')).toMatch(/^模型:\s*/);
    const btnTextWithThink = (await modelBtn.innerText()).trim();
    expect(btnTextWithThink, `支持思考模型复合按钮应展示短名与思考强度短标，实测：${btnTextWithThink}`).toMatch(/默认|低|中|高|极高|极限/);

    // 3) 切换至声明不支持思考的模型（gpt-4o）：按钮隐藏强度短标，轻菜单第 2 行仅设 aria-disabled="true"（非原生 disabled）
    await modelBtn.click();
    const hub = page.locator('[data-testid="model-hub-popover"]');
    await expect(hub).toBeVisible({ timeout: 6_000 });
    await hub.locator('[data-testid="model-picker-row"]').click();
    const modelSub = page.locator('[data-testid="model-submenu"]');
    await expect(modelSub).toBeVisible({ timeout: 6_000 });
    const noThinkOpt = modelSub.getByRole('button', { name: /gpt-4o/i }).first();
    await expect(noThinkOpt, '模型子菜单应包含声明不支持思考的 gpt-4o 选项').toBeVisible({ timeout: 6_000 });
    await noThinkOpt.click();
    await expect(hub).toBeHidden({ timeout: 5_000 });

    const btnTextNoThink = (await modelBtn.innerText()).trim();
    expect(btnTextNoThink, `不支持思考的模型不应在复合按钮展示强度短标，实测：${btnTextNoThink}`).not.toMatch(/默认|低|中|高|极高|极限/);

    await modelBtn.click();
    await expect(hub).toBeVisible();
    const effortRow = hub.locator('[data-testid="model-effort-row"]');
    await expect(effortRow, '不支持思考时第 2 行须设 aria-disabled="true"').toHaveAttribute('aria-disabled', 'true');
    expect(await effortRow.getAttribute('disabled'), '不支持思考时不得使用原生 disabled 属性').toBeNull();
    expect(await effortRow.evaluate((el) => Boolean(el.disabled)), '不支持思考时 DOM disabled 属性必须为 false').toBe(false);
    await expect(effortRow).toContainText('不支持');
    await effortRow.hover();
    await page.waitForTimeout(250);
    const lockedSub = page.locator('[data-testid="effort-submenu"]');
    if (await lockedSub.isVisible().catch(() => false)) {
      await expect(lockedSub).toHaveAttribute('role', 'region');
    }
    await page.keyboard.press('Escape');
  } finally {
    await prov.restore();
  }

  // 4) 收窄窗格至最小 288px：渐进隐藏文字并保留紧凑图标，工具行零横向溢出
  await selectSplitCount(page, 4);
  await page.setViewportSize({ width: 1220, height: 860 });
  await page.waitForTimeout(200);
  const narrowCheck = await page.evaluate(() => {
    const pane = document.querySelector('[data-testid="pane"]');
    const composer = pane?.querySelector('[data-cgui="composer"]');
    const toolRow = composer?.querySelector('[data-cgui="model-selector"]')?.parentElement;
    return {
      paneW: pane ? Math.round(pane.getBoundingClientRect().width) : 0,
      composerOverflow: composer ? composer.scrollWidth - composer.clientWidth : 0,
      toolRowOverflow: toolRow ? toolRow.scrollWidth - toolRow.clientWidth : 0,
    };
  });
  expect(narrowCheck.composerOverflow, `窄窗格 (${narrowCheck.paneW}px) 输入区不得横向溢出`).toBeLessThanOrEqual(2);
  expect(narrowCheck.toolRowOverflow, `窄窗格 (${narrowCheck.paneW}px) 工具行不得横向溢出`).toBeLessThanOrEqual(2);
});

test('T27 [B30] 桌面一级 2 行轻菜单、双互斥侧滑子菜单避边与左翻、搜索/IME 保护、1M 保开与完整键盘闭环', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true });

  const trigger = page.locator('[data-cgui="model-selector"] > button').first();
  await trigger.click();

  // 1) 一级轻菜单仅 2 行，且仅在展开后呈现外包 [data-cgui="effort-selector"]
  const hub = page.locator('[data-testid="model-hub-popover"]');
  await expect(hub).toBeVisible({ timeout: 6_000 });
  const pickerRow = hub.locator('[data-testid="model-picker-row"]');
  const effortWrap = hub.locator('[data-cgui="effort-selector"]');
  const effortRow = effortWrap.locator('[data-testid="model-effort-row"]');
  await expect(pickerRow).toBeVisible();
  await expect(effortRow).toBeVisible();
  await expect(pickerRow).toHaveAttribute('aria-haspopup', 'menu');
  await expect(effortRow).toHaveAttribute('aria-haspopup', 'menu');
  // 一级轻菜单不应直接平铺模型长列表
  expect(await hub.locator('[data-testid="model-submenu"]').count(), '刚展开一级轻菜单时不应平铺完整模型列表').toBe(0);

  // 2) 键盘 ArrowRight 打开模型侧滑二级子菜单，验证搜索打字、移开鼠标与 IME Escape 不误关、1M 开关保开
  await pickerRow.focus();
  await page.keyboard.press('ArrowRight');
  const modelSub = page.locator('[data-testid="model-submenu"]');
  await expect(modelSub, '按 ArrowRight 应弹出 [data-testid="model-submenu"]').toBeVisible({ timeout: 5_000 });

  // 校验边界完整落在视口 [4px] 内
  const modelSubBox = await modelSub.boundingBox();
  expect(modelSubBox.x).toBeGreaterThanOrEqual(4);
  expect(modelSubBox.y).toBeGreaterThanOrEqual(4);
  expect(modelSubBox.x + modelSubBox.width).toBeLessThanOrEqual(1440 - 4);
  expect(modelSubBox.y + modelSubBox.height).toBeLessThanOrEqual(900 - 4);

  const searchInput = modelSub.locator('input[type="text"], input[type="search"], input').first();
  await expect(searchInput, '模型子菜单应包含搜索框').toBeVisible();
  await searchInput.click();
  await searchInput.fill('sonnet');
  // 移开鼠标指针至远端空白处：子菜单与主弹窗均不得误关
  await page.mouse.move(10, 10);
  await page.waitForTimeout(300);
  await expect(modelSub, '搜索框输入并移开鼠标后模型子菜单不得误关').toBeVisible();
  await expect(hub).toBeVisible();

  // 模拟 IME 组字态按 Escape：不得关闭子菜单或主弹窗
  await searchInput.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  await expect(modelSub, 'IME 组字态按 Escape 不得误关模型子菜单').toBeVisible();
  await searchInput.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
  });
  await searchInput.fill('');

  // 切换 1M 开关后子菜单保持打开
  const oneMToggle = modelSub.getByRole('button', { name: /1M/i }).or(modelSub.getByRole('switch', { name: /1M/i })).first();
  if (await oneMToggle.isVisible().catch(() => false)) {
    await oneMToggle.click();
    await page.waitForTimeout(120);
    await expect(modelSub, '切换 1M 上下文开关后模型子菜单应保持打开').toBeVisible();
  }

  // 3) 切换至「思考强度」行：双子菜单严格互斥
  await effortRow.click();
  const effortSub = page.locator('[data-testid="effort-submenu"]');
  await expect(effortSub, '点击思考强度行应弹出 [data-testid="effort-submenu"]').toBeVisible({ timeout: 5_000 });
  await expect(modelSub, '两二级子菜单必须严格互斥（开启思考强度后模型子菜单应关闭）').toBeHidden({ timeout: 3_000 });
  await expect(effortSub).toHaveAttribute('role', 'menu');

  const effBox = await effortSub.boundingBox();
  expect(effBox.x).toBeGreaterThanOrEqual(4);
  expect(effBox.y).toBeGreaterThanOrEqual(4);
  expect(effBox.x + effBox.width).toBeLessThanOrEqual(1440 - 4);
  expect(effBox.y + effBox.height).toBeLessThanOrEqual(900 - 4);

  // 4) ArrowLeft / Escape 仅关二级子菜单并退焦回来源行，再按 Escape 才关主弹窗
  await page.keyboard.press('ArrowLeft');
  await expect(effortSub, '按 ArrowLeft 应仅关闭二级子菜单').toBeHidden({ timeout: 3_000 });
  await expect(hub, '按 ArrowLeft 后一级轻菜单应保持打开').toBeVisible();
  const focusedAfterLeft = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
  expect(focusedAfterLeft, '退回一级轻菜单后焦点应回到来源行 model-effort-row').toBe('model-effort-row');

  // 重新打开思考强度子菜单，键盘选「高」后双菜单关闭、按钮更新且焦点归还复合触发钮
  await page.keyboard.press('ArrowRight');
  await expect(effortSub).toBeVisible();
  const highOpt = effortSub.locator('[data-testid="effort-option-high"]');
  await expect(highOpt).toHaveAttribute('role', 'menuitemradio');
  await highOpt.focus();
  await page.keyboard.press('Enter');
  await expect(effortSub).toBeHidden({ timeout: 4_000 });
  await expect(hub).toBeHidden({ timeout: 4_000 });
  await expect(trigger, '选中「高」后复合触发钮应即时显示「高」').toContainText('高');
  const focusedBack = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-cgui="model-selector"]')));
  expect(focusedBack, '选完强度关闭弹窗后焦点应归还复合触发按钮').toBe(true);

  // 5) 选中具体模型后双菜单关闭、触发钮更新短名且焦点归还
  await trigger.click();
  await expect(hub).toBeVisible();
  await pickerRow.click();
  await expect(modelSub).toBeVisible();
  await modelSub.getByRole('button', { name: /Sonnet/i }).first().click();
  await expect(hub).toBeHidden({ timeout: 4_000 });
  await expect(trigger, '选中 Sonnet 后触发钮应更新模型短名').toContainText(/Sonnet/i);

  // 6) 贴近视口右缘自动翻转至左侧展开不裁切（2 分屏聚焦右窗格）
  await selectSplitCount(page, 2);
  await focusPane(page, 1);
  const rightTrigger = page.locator('[data-testid="pane"]').nth(1).locator('[data-cgui="model-selector"] > button').first();
  if (await rightTrigger.isVisible().catch(() => false)) {
    await rightTrigger.click();
    const rHub = page.locator('[data-testid="model-hub-popover"]');
    await expect(rHub).toBeVisible();
    await rHub.locator('[data-testid="model-picker-row"]').click();
    const rSub = page.locator('[data-testid="model-submenu"]');
    await expect(rSub).toBeVisible();
    const rb = await rSub.boundingBox();
    expect(rb.x, '右缘翻转子菜单左边界应 >=4px').toBeGreaterThanOrEqual(4);
    expect(rb.x + rb.width, '右缘翻转子菜单右边界应 <=视口宽-4px（不裁切）').toBeLessThanOrEqual(1440 - 4);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }
});

test('T28 [B31] 多窗格会话隔离持久化、模型能力自动回落提示、<640px 原地钻取 [4px] 夹紧与移动端固定底栏', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMainSession(page, { cleanStorage: true, initStorage: { 'cgui-restore-last-session': '1' } });

  // 1) 双分屏会话隔离：左格（MAIN_SID）设 Opus + 低，右格（SECONDARY_SID）设 Sonnet + 高，切换聚焦互不串扰
  await selectSplitCount(page, 2);
  await focusPane(page, 1);
  await page.locator('[data-cgui="session-row"]').filter({ hasText: 'R325_SECONDARY_SESSION' }).first().click();
  await expect(page.locator('[data-testid="pane"]').nth(1)).toContainText('R325_SECONDARY_REPLY', { timeout: 10_000 });

  const pickEffortInPane = async (paneIdx, effortId) => {
    await focusPane(page, paneIdx);
    const btn = page.locator('[data-testid="pane"]').nth(paneIdx).locator('[data-cgui="model-selector"] > button').first();
    await btn.click();
    const hub = page.locator('[data-testid="model-hub-popover"]');
    await expect(hub).toBeVisible();
    await hub.locator('[data-testid="model-effort-row"]').click();
    await page.locator(`[data-testid="effort-option-${effortId}"]`).click();
    await expect(hub).toBeHidden();
    return btn;
  };

  const leftBtn = await pickEffortInPane(0, 'low');
  const rightBtn = await pickEffortInPane(1, 'high');

  await focusPane(page, 0);
  await expect(leftBtn, '左格会话应维持自身强度「低」不串扰').toContainText('低');
  await focusPane(page, 1);
  await expect(rightBtn, '右格会话应维持自身强度「高」不串扰').toContainText('高');

  // 刷新后各自持久化恢复
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 15_000 });
  await focusPane(page, 0);
  await expect(page.locator('[data-testid="pane"]').nth(0).locator('[data-cgui="model-selector"] > button').first()).toContainText('低');

  // 2) 单模型能力自动回落：激活含不支持思考模型（gpt-4o）的临时 Provider，先选高/极限档再切至 gpt-4o，自动回落并隐藏短标
  await selectSplitCount(page, 1);
  const prov28 = await withTemporaryNoThinkProvider();
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });
    await focusPane(page, 0);
    const singleBtn = page.locator('[data-cgui="model-selector"] > button').first();
    await singleBtn.click();
    const hub1 = page.locator('[data-testid="model-hub-popover"]');
    await expect(hub1).toBeVisible({ timeout: 6_000 });
    await hub1.locator('[data-testid="model-effort-row"]').click();
    const maxOpt = page.locator('[data-testid="effort-option-max"], [data-testid="effort-option-high"]').last();
    if (await maxOpt.isVisible().catch(() => false)) await maxOpt.click();
    await expect(hub1).toBeHidden();

    await singleBtn.click();
    await hub1.locator('[data-testid="model-picker-row"]').click();
    const noThink28 = page.locator('[data-testid="model-submenu"]').getByRole('button', { name: /gpt-4o/i }).first();
    await expect(noThink28, '模型子菜单应包含声明不支持思考的 gpt-4o 选项').toBeVisible({ timeout: 6_000 });
    await noThink28.click();
    await expect(hub1).toBeHidden();
    expect((await singleBtn.innerText()).trim(), '切至不支持思考的 gpt-4o 后强度短标应自动回落隐藏').not.toMatch(/极限|极高|高|中|低/);
  } finally {
    await prov28.restore();
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="composer"]').first()).toBeVisible({ timeout: 15_000 });

  // 3) 极窄视口 (<640px，560×800)：原地卡片钻取，两行不带 aria-haspopup="menu"，带返回按钮且 [4px] 视口夹紧零裁切
  await page.setViewportSize({ width: 560, height: 800 });
  await page.waitForTimeout(200);
  const narrowTrigger = page.locator('[data-cgui="model-selector"] > button').first();
  await narrowTrigger.click();
  const narrowHub = page.locator('[data-testid="model-hub-popover"]');
  await expect(narrowHub).toBeVisible();
  expect(await narrowHub.locator('[data-testid="model-picker-row"]').getAttribute('aria-haspopup'), '<640px 钻取态不应挂 aria-haspopup="menu"').toBeNull();
  expect(await narrowHub.locator('[data-testid="model-effort-row"]').getAttribute('aria-haspopup'), '<640px 钻取态不应挂 aria-haspopup="menu"').toBeNull();

  await narrowHub.locator('[data-testid="model-picker-row"]').click();
  const backBtn = narrowHub.locator('[data-testid="model-hub-back"]');
  await expect(backBtn, '<640px 钻取后轻菜单卡片顶部应呈现 [data-testid="model-hub-back"]').toBeVisible({ timeout: 5_000 });
  await expect(narrowHub.locator('[data-testid="model-submenu"]'), '钻取视图应在轻菜单卡片内原地呈现').toBeVisible();

  const narrowBox = await narrowHub.boundingBox();
  expect(narrowBox.x, '<640px 卡片左边界须 >=4px').toBeGreaterThanOrEqual(4);
  expect(narrowBox.x + narrowBox.width, '<640px 卡片右边界须 <=556px').toBeLessThanOrEqual(560 - 4);
  const narrowXOverflow = await narrowHub.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(narrowXOverflow, '<640px 钻取视图不得出现横向溢出').toBeLessThanOrEqual(2);

  await backBtn.click();
  await expect(narrowHub.locator('[data-testid="model-picker-row"]'), '点返回应切回一级 2 行视图').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(narrowHub).toBeHidden();

  // 4) 移动端 390×844 抽屉：一级目录无独立「推理力度」，进入「Provider / 模型」页底部固定 [data-testid="mobile-effort-section"]
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: '打开会话列表菜单' }).first().click();
  await page.waitForTimeout(250);
  const drawerRoot = page.locator('aside, [role="dialog"]').first();
  const rootText = await drawerRoot.innerText();
  expect(rootText, '移动端抽屉一级目录不应再有独立的「推理力度」入口').not.toContain('推理力度');

  const providerEntry = page.getByRole('button', { name: /Provider|模型/ }).first();
  await expect(providerEntry, '移动端抽屉应存在「Provider / 模型」入口').toBeVisible({ timeout: 6_000 });
  await providerEntry.click();
  const mobileEffort = page.locator('[data-testid="mobile-effort-section"]');
  await expect(mobileEffort, '移动端「Provider / 模型」页底部应固定呈现 [data-testid="mobile-effort-section"]').toBeVisible({ timeout: 8_000 });

  // 确认其位于视口底部且可见可交互
  const meBox = await mobileEffort.boundingBox();
  expect(meBox && meBox.y + meBox.height, '移动端固定底栏应落在 844px 视口内').toBeLessThanOrEqual(844 + 2);
});
