import { test, expect } from '@playwright/test';

const SID = process.env.R351_SID || 'a3510001-0000-4000-8000-000000000001';
const HASH = process.env.R351_HASH || '';

async function openAskCard(page, reqId, questions) {
  const pageErrors = [];
  page.on('pageerror', (err) => {
    const msg = String(err?.message || err);
    if (/due to access control checks/i.test(msg)) return;
    pageErrors.push(msg);
  });

  let pending = [{
    id: reqId,
    sessionId: SID,
    toolName: 'AskUserQuestion',
    toolInput: { questions },
    nonce: `nonce-${reqId}`,
    createdAt: Date.now(),
  }];
  const responses = [];

  await page.route('**/api/permissions/pending**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: pending }),
    });
  });

  await page.route('**/api/permissions/respond/*', async (route) => {
    const url = route.request().url();
    const id = decodeURIComponent(url.split('/api/permissions/respond/')[1].split('?')[0]);
    const body = route.request().postDataJSON();
    responses.push({ id, body });
    pending = pending.filter((item) => item.id !== id);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui_guide_tour_done', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
      localStorage.setItem('cgui-whats-new-seen', '99.99.99');
    } catch {}
  });

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const wsBtn = page.getByRole('button', { name: 'workspace', exact: true }).first();
  await expect(wsBtn, '种子工作区应出现在左侧栏').toBeVisible({ timeout: 15_000 });
  const row = page.getByText('R351 AskUserQuestion 测试会话').first();
  if (!(await row.isVisible().catch(() => false))) {
    await wsBtn.click();
  }
  await expect(row, '种子测试会话应出现在左侧栏').toBeVisible({ timeout: 15_000 });
  await row.click();

  const pane = page.getByTestId('pane').first();
  await expect(pane.getByText('Claude 需要你的选择').first(), 'AskUserQuestion 提问卡应展示').toBeVisible({ timeout: 12_000 });
  return { pane, responses, pageErrors };
}

test('T01 [复现核心] 多题 AskUserQuestion 跳过第 2 题不作废整张卡，保留第 1/3 题回答并结构化提交', async ({ page }) => {
  const questions = [
    { header: '数据库', question: '选择数据库引擎？', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
    { header: '缓存', question: '是否接入 Redis？', options: [{ label: '需要 Redis' }, { label: '暂不需要' }] },
    { header: '部署', question: '目标部署平台？', multiSelect: true, options: [{ label: 'macOS' }, { label: 'Windows' }] },
  ];
  const { pane, responses, pageErrors } = await openAskCard(page, 'req-r351-t01', questions);

  // Q1 单选 → 自动进 Q2
  await expect(pane.getByText('选择数据库引擎？')).toBeVisible();
  await pane.getByRole('button', { name: 'PostgreSQL' }).click();
  await expect(pane.getByText('是否接入 Redis？')).toBeVisible({ timeout: 5_000 });

  // Q2 点跳过 → 只跳过 Q2 并前进到 Q3，绝不提前提交整张卡
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect(pane.getByText('目标部署平台？'), '跳过第 2 题后应进入第 3 题，卡片保持打开').toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(300);
  expect(responses.length, '跳过中间单题时严禁提交或拒绝整个 AskUserQuestion').toBe(0);

  // 回看第 2 题确认已有已跳过提示，不丢第 1 题答案
  await pane.getByRole('button', { name: '← 上一题' }).click();
  await expect(pane.getByText('是否接入 Redis？')).toBeVisible();
  await expect(pane.getByText(/已跳过/).first(), '回看被跳过的题目应可见已跳过状态提示').toBeVisible();

  // 返回第 3 题多选并提交
  await pane.getByRole('button', { name: '下一题 →' }).click();
  await expect(pane.getByText('目标部署平台？')).toBeVisible();
  await pane.getByRole('button', { name: 'macOS' }).click();
  await pane.getByRole('button', { name: /^提交/ }).click();

  await expect.poll(() => responses.length, { timeout: 8_000 }).toBe(1);
  const { body } = responses[0];
  expect(body.decision, '存在已回答题目时须以 allow 结构化提交').toBe('allow');
  expect(body.updatedInput?.answers?.['选择数据库引擎？']).toBe('PostgreSQL');
  expect(body.updatedInput?.answers?.['是否接入 Redis？']).toMatch(/跳过/);
  expect(body.updatedInput?.answers?.['目标部署平台？']).toBe('macOS');
  expect(pageErrors).toEqual([]);
});

test('T02 [边界] 末题点跳过但前题未答时不提交、跳回未答题，且回头改选能清除跳过态', async ({ page }) => {
  const questions = [
    { header: '语言', question: '前端框架选型？', options: [{ label: 'React' }, { label: 'Vue' }] },
    { header: '样式', question: '样式方案？', options: [{ label: 'Tailwind' }, { label: 'CSS Modules' }] },
  ];
  const { pane, responses, pageErrors } = await openAskCard(page, 'req-r351-t02', questions);

  // Q1 不答直接点下一题 → 进入 Q2
  await expect(pane.getByText('前端框架选型？')).toBeVisible();
  await pane.getByRole('button', { name: '下一题 →' }).click();
  await expect(pane.getByText('样式方案？')).toBeVisible();

  // Q2（末题）点跳过 → 因 Q1 未处理，不得提交整张卡，应跳转回 Q1
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect(pane.getByText('前端框架选型？'), '前题未处理时末题跳过应跳回未处理的第 1 题').toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(300);
  expect(responses.length, '尚有未处理题目时绝不提交整张卡').toBe(0);

  // 去 Q2 验证已跳过，再改选 Tailwind 清除跳过态
  await pane.getByRole('button', { name: '下一题 →' }).click();
  await expect(pane.getByText(/已跳过/).first()).toBeVisible();
  await pane.getByRole('button', { name: 'Tailwind' }).click();
  await expect(pane.getByText(/已跳过/)).toHaveCount(0);

  // 回到 Q1 选 React，然后提交验证两题都保留真实选项（无跳过残留）
  await pane.getByRole('button', { name: '← 上一题' }).click();
  await pane.getByRole('button', { name: 'React' }).click();
  // 选中后切到 Q2（末题）显示提交按钮
  const submitBtn = pane.getByRole('button', { name: /^提交/ });
  await expect(submitBtn).toBeVisible({ timeout: 5_000 });
  await submitBtn.click();

  await expect.poll(() => responses.length, { timeout: 8_000 }).toBe(1);
  const { body } = responses[0];
  expect(body.decision).toBe('allow');
  expect(body.updatedInput?.answers?.['前端框架选型？']).toBe('React');
  expect(body.updatedInput?.answers?.['样式方案？']).toBe('Tailwind');
  expect(pageErrors).toEqual([]);
});

test('T03 [末题直跳] 前面题目已全部答完、末题点跳过时立即结构化提交并保留前题答案', async ({ page }) => {
  const questions = [
    { header: '认证', question: '鉴权方式？', options: [{ label: 'JWT' }, { label: 'Session' }] },
    { header: '日志', question: '日志级别？', multiSelect: true, options: [{ label: 'Info' }, { label: 'Debug' }] },
  ];
  const { pane, responses, pageErrors } = await openAskCard(page, 'req-r351-t03', questions);

  // Q1 单选 → 自动进 Q2
  await pane.getByRole('button', { name: 'JWT' }).click();
  await expect(pane.getByText('日志级别？')).toBeVisible({ timeout: 5_000 });

  // Q2（末题）点跳过 → 所有题目均已处理且存在已答题目 → 立即 allow 提交
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect.poll(() => responses.length, { timeout: 8_000 }).toBe(1);
  const { body } = responses[0];
  expect(body.decision, '前题已答、末题跳过须以 allow 结构化提交，保留前题答案').toBe('allow');
  expect(body.updatedInput?.answers?.['鉴权方式？']).toBe('JWT');
  expect(body.updatedInput?.answers?.['日志级别？']).toMatch(/跳过/);
  expect(pageErrors).toEqual([]);
});

test('T04 [全跳过] 多题全部逐一跳过时最后一题按 deny + 跳过备注正常收尾', async ({ page }) => {
  const questions = [
    { header: 'A', question: '全跳过题一？', options: [{ label: '一' }] },
    { header: 'B', question: '全跳过题二？', options: [{ label: '二' }] },
  ];
  const { pane, responses, pageErrors } = await openAskCard(page, 'req-r351-t04a', questions);
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect(pane.getByText('全跳过题二？'), '仅跳过第 1 题时应进入第 2 题，不提前拒绝整张卡').toBeVisible({ timeout: 5_000 });
  expect(responses.length, '仅跳过第 1 题时尚未提交').toBe(0);
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect.poll(() => responses.length, { timeout: 8_000 }).toBe(1);
  expect(responses[0].body.decision).toBe('deny');
  expect(String(responses[0].body.reason || '')).toMatch(/跳过/);
  expect(pageErrors).toEqual([]);
});

test('T05 [单题回归] 单题 AskUserQuestion 点跳过按既有 deny + 跳过备注行为收尾', async ({ page }) => {
  const questions = [
    { header: '单题', question: '唯一的问题？', options: [{ label: '确定' }, { label: '取消' }] },
  ];
  const { pane, responses, pageErrors } = await openAskCard(page, 'req-r351-t05', questions);
  await pane.getByRole('button', { name: '跳过', exact: true }).click();
  await expect.poll(() => responses.length, { timeout: 8_000 }).toBe(1);
  expect(responses[0].body.decision).toBe('deny');
  expect(String(responses[0].body.reason || '')).toMatch(/跳过/);
  expect(pageErrors).toEqual([]);
});
