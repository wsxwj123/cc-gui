import { test, expect } from '@playwright/test';

async function openSession(page, sessionKeyword) {
  await page.addInitScript(() => {
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch {}
  });
  await page.goto('/');
  const firstRow = page.locator('[data-cgui="session-row"]').first();
  if (!(await firstRow.isVisible().catch(() => false))) {
    const wsBtn = page.getByText('r334-demo-workspace').first();
    await expect(wsBtn).toBeVisible();
    await wsBtn.click();
  }
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionKeyword }).first();
  await expect(targetRow).toBeVisible();
  await targetRow.click();
}

async function openMonitorPanel(page) {
  const monitor = page.locator('[data-cgui="agent-monitor"]');
  if (await monitor.isVisible().catch(() => false)) return monitor;
  const quickBtn = page.getByTestId('quick-panel-monitor');
  if (await quickBtn.isVisible().catch(() => false)) {
    await quickBtn.click();
  } else {
    await page.getByTestId('quick-panels-more').click();
    await page.getByTestId('more-panel-monitor').click();
  }
  await expect(monitor).toBeVisible();
  return monitor;
}

test('T01 工作流卡片切换泳道视图展示并行阶段、耗时跨度、阻塞等待并一键跳转子代理详情', async ({ page }) => {
  await openSession(page, 'R334_WORKFLOW_SESSION');

  const card = page.locator('[data-wf-card]').first();
  await expect(card).toBeVisible();
  await expect(card.getByText('并行研判流水线')).toBeVisible();

  // 存在列表/泳道视图切换，点击切至泳道视图
  const swimlaneBtn = card.getByRole('button', { name: '泳道' });
  await expect(swimlaneBtn).toBeVisible();
  await swimlaneBtn.click();
  await expect(swimlaneBtn).toHaveAttribute('aria-pressed', 'true');

  // 校验两个阶段、全部 4 名助手、耗时跨度与阻塞/等待信息均在泳道视图中呈现且无 NaN
  await expect(card.getByText('并行调研').first()).toBeVisible();
  await expect(card.getByText('汇总复核').first()).toBeVisible();
  await expect(card.getByText('前沿调研员').first()).toBeVisible();
  await expect(card.getByText('竞品分析员').first()).toBeVisible();
  await expect(card.getByText('报告汇总员').first()).toBeVisible();
  await expect(card.getByText('合规复核员').first()).toBeVisible();
  await expect(card.getByText(/12s/).first()).toBeVisible();
  await expect(card.getByText(/18s/).first()).toBeVisible();
  await expect(card.getByText(/等待|已拦截|排队/).first()).toBeVisible();

  const cardText = await card.innerText();
  expect(cardText).not.toMatch(/NaN|Infinity/);

  // 泳道行一键跳转子代理详情（复用既有子代理详情视图）
  const alphaLane = card.getByRole('button', { name: /前沿调研员/ }).first();
  await expect(alphaLane).toBeVisible();
  await alphaLane.click();
  await expect(page.getByText('R334_ALPHA_REPORT_OK')).toBeVisible();
});

test('T02 监控面板子代理区切换时间线泳道展示并行时间线并支持一键跳转子代理详情', async ({ page }) => {
  await openSession(page, 'R334_WORKFLOW_SESSION');
  const monitor = await openMonitorPanel(page);

  await expect(monitor.getByText('code-reviewer')).toBeVisible();
  await expect(monitor.getByText('perf-auditor')).toBeVisible();

  const timelineBtn = monitor.getByRole('button', { name: '时间线' });
  await expect(timelineBtn).toBeVisible();
  await timelineBtn.click();
  await expect(timelineBtn).toHaveAttribute('aria-pressed', 'true');

  // 时间线视图中展示两个子代理条目，无 NaN
  await expect(monitor.getByText('code-reviewer').first()).toBeVisible();
  await expect(monitor.getByText('perf-auditor').first()).toBeVisible();
  const monitorText = await monitor.innerText();
  expect(monitorText).not.toMatch(/NaN|Infinity/);

  // 一键点击时间线泳道条目跳转到对应子代理详情
  const reviewerLane = monitor.getByRole('button', { name: /code-reviewer|代码安全复查/ }).first();
  await expect(reviewerLane).toBeVisible();
  await reviewerLane.click();
  await expect(page.getByText('R334_SUB1_CONTENT_OK')).toBeVisible();
});

test('T03 缺失时间戳工作流降级渲染无 NaN 且 280px 窄监控面板无横向溢出', async ({ page }) => {
  await openSession(page, 'R334_NOTIMESTAMP_SESSION');

  const card = page.locator('[data-wf-card]').first();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '泳道' }).click();

  await expect(card.getByText('无时标助手甲')).toBeVisible();
  await expect(card.getByText('无时标助手乙')).toBeVisible();
  await expect(card.getByText(/无时间轴|顺序展示/).first()).toBeVisible();
  await expect(card.getByText('排队').first()).toBeVisible();
  const text = await card.innerText();
  expect(text).not.toMatch(/NaN|Infinity/);

  // 打开右侧监控面板并模拟 280px 窄宽验证时间线泳道不横向撑爆
  await openSession(page, 'R334_WORKFLOW_SESSION');
  const monitor = await openMonitorPanel(page);
  await monitor.evaluate((el) => {
    const parent = el.parentElement;
    if (parent) {
      parent.style.width = '280px';
      parent.style.maxWidth = '280px';
    }
    el.style.width = '280px';
    el.style.maxWidth = '280px';
  });
  await monitor.getByRole('button', { name: '时间线' }).click();
  await expect(monitor.getByText('code-reviewer').first()).toBeVisible();

  const overflow = await monitor.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(2);
});

test('T04 相邻回归：工作流卡片与监控面板默认保持列表视图且原有查看与折叠正常', async ({ page }) => {
  await openSession(page, 'R334_WORKFLOW_SESSION');

  // 工作流卡片默认列表视图：既有阶段展开与助手行点击查看可用
  const card = page.locator('[data-wf-card]').first();
  await expect(card).toBeVisible();
  await expect(card.getByText('并行研判流水线')).toBeVisible();
  const phase1Btn = card.getByRole('button', { name: /并行调研/ }).first();
  await expect(phase1Btn).toBeVisible();
  if ((await phase1Btn.getAttribute('aria-expanded')) === 'false') {
    await phase1Btn.click();
  }
  await expect(card.getByText('前沿调研员')).toBeVisible();

  // 监控面板默认列表视图：既有「查看」按钮直接可用
  const monitor = await openMonitorPanel(page);
  const subRowCard = monitor.locator('div').filter({ hasText: 'toolu_sub_r334_1' }).filter({ has: page.getByRole('button', { name: '查看' }) }).last();
  await expect(subRowCard).toBeVisible();
  await subRowCard.getByRole('button', { name: '查看' }).click();
  await expect(page.getByText('R334_SUB1_CONTENT_OK')).toBeVisible();
});
