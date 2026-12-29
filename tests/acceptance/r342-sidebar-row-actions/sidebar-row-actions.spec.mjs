import { test, expect } from '@playwright/test';

const TITLE_A = 'R342会话甲：架构评审记录';
const TITLE_B = 'R342会话乙：接口联调记录';
const TITLE_C = 'R342会话丙：归档回归测试';

async function bootApp(page) {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('__r342_seeded')) {
      sessionStorage.setItem('__r342_seeded', '1');
      localStorage.clear();
      localStorage.setItem('cgui-guide-done', '1');
      localStorage.setItem('cgui_guide_tour_done', '1');
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
      localStorage.setItem('cgui-onboarding-dismissed', '1');
    }
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"]').first()).toBeVisible({ timeout: 15_000 });
  // 若首启引导浮层仍存在则跳过，确保不遮挡侧栏交互
  const skipGuide = page.getByRole('button', { name: /跳过引导|不再提示|以后再说|跳过/ }).first();
  if (await skipGuide.isVisible().catch(() => false)) {
    await skipGuide.click().catch(() => {});
  }
  // 展开工作区以显示全部测试会话行
  const rowA = page.locator('[data-cgui="session-row"]', { hasText: TITLE_A }).first();
  if (!(await rowA.isVisible().catch(() => false))) {
    await page.locator('[data-cgui="project-row"]').first().click();
  }
  await expect(rowA, '工作区展开后须展示测试会话甲').toBeVisible({ timeout: 10_000 });
}

function sessionRow(page, title) {
  return page.locator('[data-cgui="session-row"]', { hasText: title }).first();
}

async function openRowMenu(page, title) {
  const row = sessionRow(page, title);
  await row.hover();
  const btn = row.locator('[data-testid="session-actions-btn"]').first();
  await expect(btn).toBeVisible({ timeout: 5_000 });
  await btn.click();
  const menu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(menu, `点击「${title}」竖向三点须展开操作菜单`).toBeVisible({ timeout: 5_000 });
  return { row, menu };
}

test('T01 桌面行末呈现梯形盒向下箭头归档 + 垃圾桶 + 竖向三点，且桌面端三点菜单补齐 5 项且不重复归档删除', async ({ page }) => {
  await bootApp(page);
  const row = sessionRow(page, TITLE_A);
  await row.hover();

  const archiveBtn = row.locator('[data-testid="session-quick-archive-btn"]').first();
  const deleteBtn = row.locator('[data-testid="session-quick-delete-btn"]').first();
  const moreBtn = row.locator('[data-testid="session-actions-btn"]').first();

  await expect(archiveBtn, '桌面悬停须显示快捷归档按钮').toBeVisible();
  await expect(deleteBtn, '桌面悬停须显示快捷删除按钮').toBeVisible();
  await expect(moreBtn, '桌面悬停须显示竖向三点按钮').toBeVisible();

  // 校验归档按钮图标为参考图风格的细线梯形顶盖盒 + 居中向下箭头
  const archiveSvg = archiveBtn.locator('svg[data-icon="archive-box-down"]').first();
  await expect(archiveSvg, '归档快捷钮须使用细线梯形盒带向下箭头图标 data-icon="archive-box-down"').toBeVisible();
  const shapeCount = await archiveSvg.locator('path, polyline, line, rect, polygon').count();
  expect(shapeCount, '梯形盒盖+盒身+向下箭头图标须包含清晰矢量线框元素').toBeGreaterThanOrEqual(2);

  // 顺序验证：归档在左、删除居中、三点在右
  const [boxA, boxD, boxM] = await Promise.all([
    archiveBtn.boundingBox(),
    deleteBtn.boundingBox(),
    moreBtn.boundingBox(),
  ]);
  expect(boxA && boxD && boxM).toBeTruthy();
  expect(boxA.x).toBeLessThan(boxD.x);
  expect(boxD.x).toBeLessThan(boxM.x);

  // 打开竖向三点菜单：包含置顶、重命名、标记为未读、分屏打开、分支会话 5 项
  await moreBtn.click();
  const menu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(menu).toBeVisible();

  await expect(menu.locator('[data-testid="session-actions-pin"]')).toBeVisible();
  await expect(menu.locator('[data-testid="session-actions-rename"]')).toBeVisible();
  await expect(menu.locator('[data-testid="session-actions-unread"]')).toBeVisible();
  await expect(menu.locator('[data-testid="session-actions-split"]')).toBeVisible();
  await expect(menu.locator('[data-testid="session-actions-fork"]')).toBeVisible();

  // 桌面端三点菜单不再重复显示已外置的归档与删除项
  await expect(menu.locator('[data-testid="session-actions-archive"]'), '桌面端三点菜单不应重复展示归档项').not.toBeVisible();
  await expect(menu.locator('[data-testid="session-actions-delete"]'), '桌面端三点菜单不应重复展示删除项').not.toBeVisible();
});

test('T02 「标记为未读 / 标记为已读」对已选中与未选中会话均可稳定生效且切回自动清除', async ({ page }) => {
  await bootApp(page);

  // 1) 先选中会话甲，验证正文已加载
  await sessionRow(page, TITLE_A).click();
  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true })).toBeVisible({ timeout: 10_000 });

  // 2) 对当前已选中的会话甲点击「标记为未读」-> 立即显示未读圆点且不被同帧自动清掉
  {
    const { menu } = await openRowMenu(page, TITLE_A);
    const unreadItem = menu.locator('[data-testid="session-actions-unread"]');
    await expect(unreadItem).toContainText(/标记为未读/);
    await unreadItem.click();
  }
  const dotA = sessionRow(page, TITLE_A).locator('.session-dot-done').first();
  await expect(dotA, '当前已选中会话手标未读后须立即展示未读圆点').toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(250);
  await expect(dotA, '手标未读后不得被同帧观测逻辑瞬间清掉').toBeVisible();

  // 再次打开甲的菜单确认文案切为「标记为已读」
  {
    const { menu } = await openRowMenu(page, TITLE_A);
    await expect(menu.locator('[data-testid="session-actions-unread"]')).toContainText(/标记为已读/);
    await page.keyboard.press('Escape');
  }

  // 3) 切到会话乙 -> 会话甲保持未读圆点；再点回会话甲 -> 自动清除未读圆点
  await sessionRow(page, TITLE_B).click();
  await expect(page.getByText('R342_BODY_BETA_UNIQUE_CONTENT', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(dotA, '切到其他会话后，原会话手标未读圆点须继续保留').toBeVisible();

  await sessionRow(page, TITLE_A).click();
  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(dotA, '重新切回被标记未读的会话后须自动清除未读圆点').toHaveCount(0);

  // 4) 对未选中的会话乙标记未读后再经菜单标记为已读
  {
    const { menu } = await openRowMenu(page, TITLE_B);
    await menu.locator('[data-testid="session-actions-unread"]').click();
  }
  const dotB = sessionRow(page, TITLE_B).locator('.session-dot-done').first();
  await expect(dotB, '未选中会话点击标记为未读须展示未读圆点').toBeVisible();

  {
    const { menu } = await openRowMenu(page, TITLE_B);
    const readItem = menu.locator('[data-testid="session-actions-unread"]');
    await expect(readItem).toContainText(/标记为已读/);
    await readItem.click();
  }
  await expect(dotB, '再次点击标记为已读须立即清除未读圆点').toHaveCount(0);
});

test('T03 「分屏打开」将目标会话在独立窗格并排打开，对已开会话不重复新建多余窗格', async ({ page }) => {
  await bootApp(page);

  // 1) 单屏打开会话甲
  await sessionRow(page, TITLE_A).click();
  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('R342_BODY_BETA_UNIQUE_CONTENT', { exact: true })).toHaveCount(0);

  // 2) 对会话乙点击三点菜单「分屏打开」-> 进入双屏同时展示甲与乙
  {
    const { menu } = await openRowMenu(page, TITLE_B);
    const splitItem = menu.locator('[data-testid="session-actions-split"]');
    await expect(splitItem).toContainText(/分屏/);
    await splitItem.click();
  }

  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true }), '分屏后原窗格须保持会话甲').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('R342_BODY_BETA_UNIQUE_CONTENT', { exact: true }), '分屏后新窗格须加载会话乙内容').toBeVisible({ timeout: 10_000 });
  const closePaneBtns = page.getByRole('button', { name: '关闭此窗格' });
  await expect(closePaneBtns, '分屏打开后窗格数量须为 2').toHaveCount(2);

  // 3) 对已在窗格 1 打开的会话甲再次点「分屏打开」-> 聚焦已有窗格，不新建第 3 屏
  {
    const { menu } = await openRowMenu(page, TITLE_A);
    await menu.locator('[data-testid="session-actions-split"]').click();
  }
  await page.waitForTimeout(250);
  await expect(closePaneBtns, '对已打开会话再次点分屏不应重复创建第 3 屏').toHaveCount(2);
});

test('T04 相邻回归：桌面快捷归档生效且不误选会话；移动端菜单完整保留归档与删除', async ({ page }) => {
  await bootApp(page);

  // 1) 桌面选中会话甲，点击会话丙的快捷归档图标 -> 会话丙从活跃列表消失且当前仍停留在会话甲
  await sessionRow(page, TITLE_A).click();
  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true })).toBeVisible({ timeout: 10_000 });

  const rowC = sessionRow(page, TITLE_C);
  await expect(rowC).toBeVisible();
  await rowC.hover();
  await rowC.locator('[data-testid="session-quick-archive-btn"]').first().click();

  await expect(rowC, '点击快捷归档后会话丙须立即离开默认活跃列表').toHaveCount(0, { timeout: 8_000 });
  await expect(page.getByText('R342_BODY_ALPHA_UNIQUE_CONTENT', { exact: true }), '归档其他会话不得误切换当前选中会话').toBeVisible();

  // 2) 切换为移动端窄视口（390x844），确认快捷按钮隐藏且三点菜单仍保留归档与删除项
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  // 移动端先打开会话列表抽屉 -> 进入「会话与工作区」视图以看到会话行
  const openDrawer = page.getByRole('button', { name: /打开会话列表菜单|会话列表|打开侧栏|展开左侧栏|返回会话/ }).first();
  if (await openDrawer.isVisible().catch(() => false)) {
    await openDrawer.click();
  }
  const sessionsNav = page.getByRole('button', { name: '会话与工作区' }).first();
  if (await sessionsNav.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await sessionsNav.click();
  }
  const mobileProj = page.locator('[data-cgui="project-row"]').first();
  const mobileRowB = sessionRow(page, TITLE_B);
  if (!(await mobileRowB.isVisible().catch(() => false)) && await mobileProj.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await mobileProj.click();
  }
  await expect(mobileRowB, '移动端须可访问会话列表中的会话乙').toBeVisible({ timeout: 8_000 });
  await expect(mobileRowB.locator('[data-testid="session-quick-archive-btn"]'), '移动端行末不渲染快捷归档钮').not.toBeVisible();
  await expect(mobileRowB.locator('[data-testid="session-quick-delete-btn"]'), '移动端行末不渲染快捷删除钮').not.toBeVisible();

  await mobileRowB.locator('[data-testid="session-actions-btn"]').first().click();
  const mobileMenu = page.locator('[data-testid="session-actions-menu"]').first();
  await expect(mobileMenu).toBeVisible({ timeout: 5_000 });
  await expect(mobileMenu.locator('[data-testid="session-actions-archive"]'), '移动端三点菜单须保留归档选项').toBeVisible();
  await expect(mobileMenu.locator('[data-testid="session-actions-delete"]'), '移动端三点菜单须保留删除选项').toBeVisible();
});
