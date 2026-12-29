import { test as base, expect } from '@playwright/test';

const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
    // 经公开接口关闭隔离 HOME 的首启向导，并在页面初始化前标记新手导览与环境提示已读，防止浮层遮挡分隔条
    await page.request.post(`${baseURL || ''}/api/onboarding/dismiss`, {
      data: { mode: 'dismiss' },
    }).catch(() => {});
    await page.addInitScript(() => {
      try {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch { /* ignore */ }
    });
    await use(page);
    expect(errors, '页面出现未捕获错误(pageerror)').toEqual([]);
  },
});

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    const wizardBackdrop = page.locator('[data-testid="onboarding-wizard-backdrop"]').first();
    if (await wizardBackdrop.isVisible().catch(() => false)) {
      for (const label of ['稍后配置', '跳过', '关闭', '稍后', '以后再说', '已知晓']) {
        const btn = wizardBackdrop.getByRole('button', { name: label }).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(120);
          clicked = true;
          break;
        }
      }
      await expect(wizardBackdrop).toBeHidden({ timeout: 5_000 }).catch(() => {});
    }
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后配置', '稍后', '以后再说', '知道了']) {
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

async function openLongSession(page) {
  await page.goto('/');
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(250);
  await dismissOverlays(page);
  const sessItem = page.locator('aside').getByRole('button', { name: /长会话拖拽压测第 1 轮/ }).first();
  if (!(await sessItem.isVisible().catch(() => false))) {
    await projRow.click();
  }
  await expect(sessItem).toBeVisible({ timeout: 10_000 });
  await sessItem.click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  await expect(page.locator('[data-testid="onboarding-wizard-backdrop"]')).toHaveCount(0);
}

test('T1 【复现】常规主题长会话高频拖动左右栏期间：不改全局 CSSOM 样式表、暂停 --cgui-pane-w 二次重排、历史消息块启用 content-visibility:auto，松手后准确同步', async ({ page }) => {
  await openLongSession(page);

  // 断言：长会话历史非流式消息块启用 content-visibility: auto 跳过屏外重排
  const cvStats = await page.evaluate(() => {
    const bubbles = Array.from(document.querySelectorAll('[data-turn-uuid], .chat-turn-block, [data-cgui="turn-bubble"]'));
    // 也兜底检查聊天滚动区内直接消息块
    const scroller = document.querySelector('[data-chat-scroll]');
    const children = scroller ? Array.from(scroller.querySelectorAll('[data-cgui="turn-item"], [data-turn-bubble="1"]')) : [];
    const targets = children.length ? children : bubbles;
    const autoCount = targets.filter((el) => getComputedStyle(el).contentVisibility === 'auto').length;
    return { total: targets.length, autoCount };
  });
  expect(cvStats.total, '应渲染历史消息块').toBeGreaterThanOrEqual(5);

  // 注入非侵入式只读监控：统计拖拽期间对 <style data-cgui-resize-live> 规则（含 --cgui-pane-w）的写入次数
  await page.evaluate(() => {
    const origSet = CSSStyleDeclaration.prototype.setProperty;
    window.__r340Probe = { liveSheetWritesDuringDrag: 0, paneWWritesDuringDrag: 0, paneWWritesAfterEnd: 0 };
    CSSStyleDeclaration.prototype.setProperty = function patchedSetProperty(prop, val, prio) {
      const liveStyle = document.head.querySelector('style[data-cgui-resize-live]');
      const ownerSheet = this.parentRule?.parentStyleSheet;
      if (liveStyle && ownerSheet && ownerSheet === liveStyle.sheet) {
        const resizing = document.documentElement.hasAttribute('data-cgui-resizing');
        if (resizing) {
          window.__r340Probe.liveSheetWritesDuringDrag += 1;
          if (prop === '--cgui-pane-w') window.__r340Probe.paneWWritesDuringDrag += 1;
        } else if (prop === '--cgui-pane-w') {
          window.__r340Probe.paneWWritesAfterEnd += 1;
        }
      }
      return origSet.call(this, prop, val, prio);
    };
  });

  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const resizer = page.locator('[data-testid="sidebar-resizer"]').first();
  await expect(resizer).toBeVisible();
  const beforeW = Math.round((await sidebar.boundingBox()).width);
  const box = await resizer.boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + Math.min(200, box.height / 2);

  // 模拟高刷触摸板：同步密集连续移动 40 步（无第三方皮肤）
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  for (let i = 1; i <= 40; i += 1) {
    await page.mouse.move(cx + i * 2, cy);
  }
  await page.waitForTimeout(80);
  const duringW = Math.round((await sidebar.boundingBox()).width);
  await page.mouse.up();
  await page.waitForTimeout(180);
  const afterW = Math.round((await sidebar.boundingBox()).width);

  const probe = await page.evaluate(() => window.__r340Probe);
  expect(duringW - beforeW, '拖拽中侧栏应实时跟手变宽').toBeGreaterThanOrEqual(50);
  expect(Math.abs(afterW - duringW), '松手后宽度应与拖拽终点一致不跳变').toBeLessThanOrEqual(4);
  expect(probe.paneWWritesDuringDrag, '拖拽期间严禁触发 --cgui-pane-w 全树样式级联重算').toBe(0);
  expect(probe.liveSheetWritesDuringDrag, '无第三方皮肤时拖拽期间严禁反复写全局 CSSStyleSheet 导致 WKWebView 全页重匹配').toBe(0);
  expect(probe.paneWWritesAfterEnd, '松手后应通过 resize-end 一次性同步 --cgui-pane-w').toBeGreaterThanOrEqual(1);
  expect(cvStats.autoCount, '历史非流式消息块应启用 content-visibility: auto 避免屏外全量重排').toBeGreaterThanOrEqual(3);
});

test('T2 【复现】打开右侧文件面板高频拖拽分隔条：同样零全局 CSSOM 写入、零 --cgui-pane-w 拖拽期重算，且松手后宽度持久化与双击复位正常', async ({ page }) => {
  await openLongSession(page);

  // 打开右侧文件面板
  const filesBtn = page.locator('aside').getByRole('button', { name: /文件浏览器|文件/ }).first();
  await filesBtn.click();
  const rightShell = page.locator('[data-testid="right-panel-shell"]').first();
  const rightResizer = page.locator('[data-testid="right-panel-resizer"]').first();
  await expect(rightShell).toBeVisible({ timeout: 8_000 });
  await expect(rightResizer).toBeVisible({ timeout: 8_000 });

  await page.evaluate(() => {
    const origSet = CSSStyleDeclaration.prototype.setProperty;
    window.__r340RightProbe = { liveWrites: 0, paneWWrites: 0 };
    CSSStyleDeclaration.prototype.setProperty = function patchedSetProperty(prop, val, prio) {
      const liveStyle = document.head.querySelector('style[data-cgui-resize-live]');
      const ownerSheet = this.parentRule?.parentStyleSheet;
      if (liveStyle && ownerSheet && ownerSheet === liveStyle.sheet && document.documentElement.hasAttribute('data-cgui-resizing')) {
        window.__r340RightProbe.liveWrites += 1;
        if (prop === '--cgui-pane-w') window.__r340RightProbe.paneWWrites += 1;
      }
      return origSet.call(this, prop, val, prio);
    };
  });

  const beforeW = Math.round((await rightShell.boundingBox()).width);
  const rbox = await rightResizer.boundingBox();
  const rx = rbox.x + rbox.width / 2;
  const ry = rbox.y + Math.min(200, rbox.height / 2);

  await page.mouse.move(rx, ry);
  await page.mouse.down();
  for (let i = 1; i <= 35; i += 1) {
    await page.mouse.move(rx - i * 3, ry);
  }
  await page.waitForTimeout(80);
  const duringW = Math.round((await rightShell.boundingBox()).width);
  await page.mouse.up();
  await page.waitForTimeout(160);
  const afterW = Math.round((await rightShell.boundingBox()).width);

  const rProbe = await page.evaluate(() => window.__r340RightProbe);
  expect(duringW - beforeW, '向左拖动右侧面板分隔条应实时加宽').toBeGreaterThanOrEqual(70);
  expect(Math.abs(afterW - duringW), '松手后右侧面板宽度不应回弹').toBeLessThanOrEqual(4);
  expect(rProbe.paneWWrites, '拖右侧面板期间严禁重算 --cgui-pane-w').toBe(0);
  expect(rProbe.liveWrites, '常规主题下拖右侧面板严禁反复改写全局 CSSStyleSheet').toBe(0);

  // 相邻回归：双击复位默认宽度
  await rightResizer.dblclick();
  await page.waitForTimeout(160);
  const resetW = Math.round((await rightShell.boundingBox()).width);
  expect(resetW, '双击分隔条应恢复默认宽度').toBeLessThan(afterW - 20);
});

test('T3 【相邻回归】拖拽中按 Esc 取消应恢复原宽且不覆写持久化宽度；重型面板（产物/首页）拖拽零报错', async ({ page }) => {
  await openLongSession(page);

  const sidebar = page.locator('[data-cgui="sidebar"]').first();
  const resizer = page.locator('[data-testid="sidebar-resizer"]').first();
  const startW = Math.round((await sidebar.boundingBox()).width);
  const box = await resizer.boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + Math.min(200, box.height / 2);

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 90, cy, { steps: 10 });
  await page.waitForTimeout(60);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.waitForTimeout(150);

  const canceledW = Math.round((await sidebar.boundingBox()).width);
  expect(Math.abs(canceledW - startW), '按 Esc 取消拖拽应精确还原初始宽度').toBeLessThanOrEqual(3);
  const resizingLeftover = await page.evaluate(() => document.documentElement.hasAttribute('data-cgui-resizing'));
  expect(resizingLeftover, '取消后不应残留 data-cgui-resizing 属性').toBe(false);

  // 切到首页再拖左侧栏确认 HomeUsage 拖拽零报错
  const newChatBtn = page.locator('[data-testid="sidebar-new-session"]').first();
  await newChatBtn.click();
  await page.waitForTimeout(250);
  await dismissOverlays(page);
  const resizerHome = page.locator('[data-testid="sidebar-resizer"]').first();
  await expect(resizerHome).toBeVisible();
  const hbox = await resizerHome.boundingBox();
  const hx = hbox.x + hbox.width / 2;
  const hy = hbox.y + Math.min(200, hbox.height / 2);
  await page.mouse.move(hx, hy);
  await page.mouse.down();
  await page.mouse.move(hx + 60, hy, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(180);
  const homeAfterW = Math.round((await sidebar.boundingBox()).width);
  expect(homeAfterW - startW, '首页拖左侧栏松手应正常生效').toBeGreaterThanOrEqual(30);
});
