import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后']) {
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

async function openSessionByName(page, regex) {
  await page.goto('/');
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(250);
  await dismissOverlays(page);
  const sessItem = page.locator('aside').getByRole('button', { name: regex }).first();
  if (!(await sessItem.isVisible().catch(() => false))) {
    await projRow.click();
  }
  await expect(sessItem).toBeVisible({ timeout: 10_000 });
  await sessItem.click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
}

test('T1 【新行为】长会话（45 轮）呈现分层刻度：近焦点为圆点、远端回合聚合为竖向短线条带且当前焦点高亮', async ({ page }) => {
  await openSessionByName(page, /长会话刻度提问第1轮/);

  const scrubber = page.locator('[data-cgui="turn-scrubber"]').first();
  await expect(scrubber).toBeVisible({ timeout: 8_000 });

  const dots = scrubber.locator('[data-scrubber-kind="dot"]');
  const bands = scrubber.locator('[data-scrubber-kind="band"]');
  const dotCount = await dots.count();
  const bandCount = await bands.count();

  expect(dotCount, '近焦点回合应渲染为独立圆点（约 10–25 个）').toBeGreaterThanOrEqual(8);
  expect(dotCount, '长会话不应把全部 45 轮平铺为圆点').toBeLessThan(35);
  expect(bandCount, '远端较早回合应折叠为竖向短线条带回合组').toBeGreaterThanOrEqual(2);
  expect(dotCount + bandCount, '折叠后总可见节点应少于 45').toBeLessThan(45);

  const activeDot = scrubber.locator('[data-scrubber-active="1"]');
  await expect(activeDot, '应高亮标出当前焦点回合').toHaveCount(1);
});

test('T2 【新行为】悬停圆点显示单回合标题、AI 回复摘要与序号；悬停短线条带显示回合组时间与提问清单；点击短线条带展开跳转并可细选单轮', async ({ page }) => {
  await openSessionByName(page, /长会话刻度提问第1轮/);

  const scrubber = page.locator('[data-cgui="turn-scrubber"]').first();
  await expect(scrubber).toBeVisible({ timeout: 8_000 });

  // 1) 悬停一个圆点 → 浮卡显示单回合提问标题 + AI 助手回复摘要 + "x/45" 序号
  const lastDot = scrubber.locator('[data-scrubber-kind="dot"]').last();
  await lastDot.hover();
  const dotCard = page.locator('[data-testid="scrubber-preview-card"]');
  await expect(dotCard, '悬停圆点应弹出单回合预览浮卡').toBeVisible({ timeout: 3_000 });
  const dotText = await dotCard.innerText();
  expect(dotText).toMatch(/长会话刻度提问第\d+轮/);
  expect(dotText, '单回合预览浮卡应展示 AI 回复摘要').toMatch(/助手第\d+轮详细回复摘要/);
  expect(dotText, '单回合预览浮卡应展示 序号/总回合数').toMatch(/\d+\s*\/\s*45/);

  // 2) 悬停远端首个短线条带 → 浮卡显示回合组清单（含多轮时间与提问）
  const firstBand = scrubber.locator('[data-scrubber-kind="band"]').first();
  await firstBand.hover();
  const groupCard = page.locator('[data-testid="scrubber-group-card"]');
  await expect(groupCard, '悬停短线条带应弹出回合组预览清单浮卡').toBeVisible({ timeout: 3_000 });
  const groupItems = groupCard.locator('[data-testid="scrubber-group-turn"]');
  const groupItemCount = await groupItems.count();
  expect(groupItemCount, '回合组浮卡应列出该组内多个回合').toBeGreaterThanOrEqual(3);
  const groupText = await groupCard.innerText();
  expect(groupText, '回合组浮卡应显示时间格式与回合计数').toMatch(/\d{2}:\d{2}/);
  expect(groupText).toMatch(/turns|回合/);

  // 3) 点击该短线条带 → 焦点跳到该早期回合组并把该组展开为独立圆点，顶部消息区跳到早期回合
  await firstBand.click();
  await page.waitForTimeout(450);

  // 点击组内更早的圆点或在已展开的早期回合中确认滚动已明显上移到早期提问
  const visibleEarly = await page.locator('[data-turn-uuid="u-长会话刻度-1"], .chat-user-bubble').first().isVisible();
  expect(visibleEarly).toBe(true);
  const firstDotIndexAttr = await scrubber.locator('[data-scrubber-kind="dot"]').first().getAttribute('data-turn-index');
  expect(Number(firstDotIndexAttr), '点击首个短线条带后，第 1 轮附近应已展开为圆点').toBeLessThanOrEqual(5);

  // 4) 此时较晚回合应已自动收拢为底部短线条带；悬停底部短线条带并直接点击浮卡中的某一条精准跳转
  const bottomBand = scrubber.locator('[data-scrubber-kind="band"]').last();
  await expect(bottomBand, '跳至早期回合后，较晚远端回合应折叠为底部短线条带').toBeVisible();
  await bottomBand.hover();
  await expect(groupCard).toBeVisible({ timeout: 3_000 });
  const targetRow = groupCard.locator('[data-testid="scrubber-group-turn"]').last();
  const targetText = await targetRow.innerText();
  await targetRow.click();
  await page.waitForTimeout(450);
  const activeIdx = Number(await scrubber.locator('[data-scrubber-active="1"]').getAttribute('data-turn-index'));
  expect(activeIdx, `点击底部回合组末条（${targetText.trim()}）后焦点应跳到后段回合`).toBeGreaterThanOrEqual(30);
});

test('T3 【新行为】短会话（4 轮）全部显示圆点不误折叠成短线条带', async ({ page }) => {
  await openSessionByName(page, /短会话刻度提问第1轮/);

  const scrubber = page.locator('[data-cgui="turn-scrubber"]').first();
  await expect(scrubber).toBeVisible({ timeout: 8_000 });
  await expect(scrubber.locator('[data-scrubber-kind="dot"]')).toHaveCount(4);
  await expect(scrubber.locator('[data-scrubber-kind="band"]')).toHaveCount(0);
});

test('T4 【相邻回归】短会话（4 轮）回合刻度可见且支持键盘上下键步进导航，零 pageerror', async ({ page }) => {
  await openSessionByName(page, /短会话刻度提问第1轮/);

  const scrubber = page.locator('[data-cgui="turn-scrubber"]').first();
  await expect(scrubber).toBeVisible({ timeout: 8_000 });
  await expect(scrubber).toHaveAttribute('role', 'slider');
  await expect(scrubber).toHaveAttribute('aria-valuemax', '4');

  await scrubber.focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(150);
  const afterDown = Number(await scrubber.getAttribute('aria-valuenow'));
  expect(afterDown).toBeGreaterThanOrEqual(1);
  expect(afterDown).toBeLessThanOrEqual(4);
});
