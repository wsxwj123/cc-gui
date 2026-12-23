import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

const TARGET_NAME = 'r285-target-workspace';

async function openApp(page) {
  await page.goto('/');
  await expect(page.locator('[data-cgui="project-row"]').first(), '侧栏工作区列表应加载出工作区').toBeVisible({ timeout: 20_000 });
  // 关掉可能阻挡点击的首启「本次更新 / 环境检查」浮层
  for (const label of ['已知晓', '跳过']) {
    const btn = page.getByRole('button', { name: label });
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
    }
  }
  // 确认 24 个工作区全部渲染，且侧栏确实存在纵向溢出滚动条
  await expect.poll(
    () => page.locator('[data-cgui="project-row"]').count(),
    { message: '侧栏应列出 24 个工作区', timeout: 15_000 },
  ).toBeGreaterThanOrEqual(24);
}

async function readSidebarScrollGeometry(page, projectName) {
  return page.evaluate((name) => {
    const rows = Array.from(document.querySelectorAll('[data-cgui="project-row"]'));
    const row = rows.find((el) => (el.textContent || '').includes(name));
    if (!row) return null;
    // 找到包含 project-row 的最近可滚动祖先容器
    let scroller = row.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) {
        break;
      }
      scroller = scroller.parentElement;
    }
    const topbar = document.querySelector('[data-cgui="topbar"]');
    const sRect = scroller ? scroller.getBoundingClientRect() : null;
    const rRect = row.getBoundingClientRect();
    const tRect = topbar ? topbar.getBoundingClientRect() : null;
    return {
      expanded: row.getAttribute('aria-expanded'),
      scrollTop: scroller ? scroller.scrollTop : null,
      scrollHeight: scroller ? scroller.scrollHeight : null,
      clientHeight: scroller ? scroller.clientHeight : null,
      offsetFromScrollerTop: sRect ? (rRect.top - sRect.top) : null,
      rowInViewport: sRect ? (rRect.top >= sRect.top - 2 && rRect.bottom <= sRect.bottom + 2) : false,
      topbarTop: tRect ? tRect.top : null,
    };
  }, projectName);
}

async function pickWorkspaceFromTopbar(page, projectName) {
  const pickerBtn = page.locator('[data-tour="workspace-picker"] button').first();
  await expect(pickerBtn, '顶栏左上角工作区按钮应可见').toBeVisible({ timeout: 10_000 });
  await pickerBtn.click();
  const opt = page.getByRole('option').filter({ hasText: projectName }).first();
  await expect(opt, `工作区下拉菜单中应包含 ${projectName}`).toBeVisible({ timeout: 10_000 });
  await opt.click();
}

test('T1 【复现】点击顶栏工作区切到列表底部目标工作区：左侧栏自动展开并滚动定位到该工作区顶部，顶栏不位移', async ({ page }) => {
  await openApp(page);
  const before = await readSidebarScrollGeometry(page, TARGET_NAME);
  expect(before, '应能找到目标工作区行').not.toBeNull();
  expect(before.rowInViewport, '前置条件：目标工作区初始应位于侧栏滚动区下方不可见').toBe(false);

  await pickWorkspaceFromTopbar(page, TARGET_NAME);

  await expect.poll(async () => {
    const g = await readSidebarScrollGeometry(page, TARGET_NAME);
    if (!g) return null;
    return {
      expanded: g.expanded,
      scrolled: g.scrollTop > 0,
      nearTop: g.offsetFromScrollerTop !== null && g.offsetFromScrollerTop >= -2 && g.offsetFromScrollerTop <= 120,
      topbarStable: g.topbarTop !== null && g.topbarTop >= -1 && g.topbarTop <= 5,
    };
  }, {
    message: '选中底部工作区后，侧栏应展开该工作区并将其滚至侧栏可视区顶部附近，且顶栏不偏移',
    timeout: 10_000,
  }).toEqual({
    expanded: 'true',
    scrolled: true,
    nearTop: true,
    topbarStable: true,
  });

  // 同时确认展开后的目标会话在视口内可见
  await expect(page.locator('[data-cgui="sidebar"]').getByText('R285 目标会话 1').first(), '展开后的目标会话应随工作区一起可见').toBeVisible({ timeout: 10_000 });
});

test('T2 【复现】再次点击顶栏已选中的同一工作区：即使工作区未切换，侧栏仍自动展开并滚回该工作区顶部', async ({ page }) => {
  await openApp(page);
  await pickWorkspaceFromTopbar(page, TARGET_NAME);
  await expect.poll(async () => (await readSidebarScrollGeometry(page, TARGET_NAME))?.expanded, { timeout: 10_000 }).toBe('true');

  // 折叠目标工作区并将侧栏手动滚回顶部
  const targetRow = page.locator('[data-cgui="project-row"]').filter({ hasText: TARGET_NAME }).first();
  await targetRow.click({ force: true });
  await page.evaluate(() => {
    const row = document.querySelector('[data-cgui="project-row"]');
    let scroller = row?.parentElement;
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) {
        scroller.scrollTop = 0;
        break;
      }
      scroller = scroller.parentElement;
    }
  });

  const reset = await readSidebarScrollGeometry(page, TARGET_NAME);
  expect(reset.scrollTop, '前置：侧栏已滚回顶部').toBe(0);
  expect(reset.expanded, '前置：目标工作区已折叠').toBe('false');

  // 再次从顶栏选择同一个工作区
  await pickWorkspaceFromTopbar(page, TARGET_NAME);

  await expect.poll(async () => {
    const g = await readSidebarScrollGeometry(page, TARGET_NAME);
    return g ? {
      expanded: g.expanded,
      scrolled: g.scrollTop > 0,
      nearTop: g.offsetFromScrollerTop !== null && g.offsetFromScrollerTop >= -2 && g.offsetFromScrollerTop <= 120,
    } : null;
  }, {
    message: '再次点击同一工作区也应展开并滚动定位到侧栏顶部',
    timeout: 10_000,
  }).toEqual({
    expanded: 'true',
    scrolled: true,
    nearTop: true,
  });
});

test('R1 【相邻回归】在侧栏直接手动滚动并点击可见工作区展开/折叠，不报错且顶栏不偏移', async ({ page }) => {
  await openApp(page);
  const firstRow = page.locator('[data-cgui="project-row"]').first();
  const initialExpanded = await firstRow.getAttribute('aria-expanded');
  await firstRow.click();
  await expect(firstRow).toHaveAttribute('aria-expanded', initialExpanded === 'true' ? 'false' : 'true');
  const g = await readSidebarScrollGeometry(page, TARGET_NAME);
  expect(g.topbarTop, '顶栏应维持在视口顶部').toBeLessThanOrEqual(5);
});
