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
  for (let round = 0; round < 4; round += 1) {
    let clicked = false;
    const tour = page.locator('[role="dialog"][aria-label="使用指引"]').first();
    if (await tour.isVisible().catch(() => false)) {
      const closeBtn = tour.getByRole('button', { name: /关闭指引|跳过|关闭|暂不/ }).first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click().catch(() => {});
        await page.waitForTimeout(150);
        clicked = true;
      }
    }
    for (const label of ['已知晓', '关闭指引', '跳过', '稍后']) {
      const btn = page.getByRole('button', { name: label }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(150);
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

async function openDemoSession(page) {
  await page.goto('/');
  const projRow = page.locator('[data-cgui="project-row"]').first();
  await expect(projRow).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(300);
  await dismissOverlays(page);
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessItem = page.locator('aside').getByRole('button', { name: /R299 UI QA 验收测试会话/ }).first();
  await expect(sessItem).toBeVisible({ timeout: 10_000 });
  await sessItem.click();
  await expect(page.locator('.chat-user-bubble').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(200);
  await dismissOverlays(page);
}

test('T1 【复现-致命】主题弹层切至「界面」「皮肤」页签不得向上越界盖死顶栏主题按钮，且点击可正常收起', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await openDemoSession(page);

  const themeBtn = page.locator('[data-cgui="theme-btn"]').first();
  await expect(themeBtn).toBeVisible();
  await themeBtn.click();

  for (const tabName of ['界面', '皮肤']) {
    const tab = page.getByRole('tab', { name: tabName }).first();
    await expect(tab).toBeVisible({ timeout: 5_000 });
    await tab.click();
    await page.waitForTimeout(150);

    const check = await page.evaluate(() => {
      const btn = document.querySelector('[data-cgui="theme-btn"]');
      const b = btn.getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const pop = Array.from(document.querySelectorAll('div'))
        .find((el) => getComputedStyle(el).position === 'fixed' && Number(getComputedStyle(el).zIndex) >= 9000 && el.getBoundingClientRect().height > 120);
      const p = pop ? pop.getBoundingClientRect() : null;
      return {
        btnBottom: Math.round(b.bottom),
        popTop: p ? Math.round(p.top) : null,
        popBottom: p ? Math.round(p.bottom) : null,
        vh: window.innerHeight,
        hitInsideBtn: Boolean(hit && btn.contains(hit)),
      };
    });
    expect(check.hitInsideBtn, `切到「${tabName}」页签后顶栏主题按钮不得被弹层遮挡`).toBe(true);
    if (check.popTop !== null) {
      expect(check.popTop, `「${tabName}」弹层顶边(${check.popTop})应位于顶栏主题按钮下方(${check.btnBottom})`).toBeGreaterThanOrEqual(check.btnBottom - 1);
      expect(check.popBottom, `「${tabName}」弹层底边(${check.popBottom})不得溢出视口(${check.vh})`).toBeLessThanOrEqual(check.vh + 1);
    }
  }

  // 再点一次顶栏主题按钮可顺利收起，不超时
  await themeBtn.click({ timeout: 3_000 });
});

test('T2 【复现-重要】右侧停靠面板向左拖宽不得在拖动中将主区压窄至 288 布局 px 以下', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openDemoSession(page);

  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  const shell = page.locator('[data-testid="right-panel-shell"]');
  await expect(shell).toBeVisible({ timeout: 5_000 });
  const resizer = page.locator('[title*="拖动调节功能面板宽度"]').first();
  await expect(resizer).toBeVisible({ timeout: 5_000 });

  const box = await resizer.boundingBox();
  const sx = box.x + box.width / 2;
  const sy = box.y + box.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  // 大幅向左拖动 460px，模拟停靠态跨边界拖向 840px
  await page.mouse.move(sx - 460, sy, { steps: 10 });
  await page.waitForTimeout(80);

  const during = await page.evaluate(() => {
    const zoom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom')) || 1;
    const shellEl = document.querySelector('[data-testid="right-panel-shell"]');
    const splitEl = document.querySelector('[data-cgui-pane-split]');
    const mode = shellEl?.getAttribute('data-panel-mode') || '';
    const splitLayoutW = splitEl ? splitEl.getBoundingClientRect().width / zoom : 0;
    return { mode, splitLayoutW: Math.round(splitLayoutW) };
  });
  await page.mouse.up();

  // 停靠态拖动时主区绝不得被压爆至 < 288 布局 px（要么停靠钳制 ≥ 288，要么实时切换浮层保持主区完整）
  expect(during.splitLayoutW, `拖动中主区布局宽(${during.splitLayoutW}px, mode=${during.mode})不得被压窄至 288px 以下`).toBeGreaterThanOrEqual(286);
});

test('T3 【复现-重要】单窗格含 TurnScrubber 且右侧留白较窄时，右隐形拖柄不得覆盖并拦截消息右侧按钮（如「重做这条回复」）的点击', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await openDemoSession(page);

  // 打开「文件」右侧面板或收窄留白，模拟常见宽内容列与 TurnScrubber 共存场景
  await page.locator('aside').getByRole('button', { name: '文件', exact: true }).first().click();
  await expect(page.locator('[data-testid="right-panel-shell"]')).toBeVisible({ timeout: 5_000 });

  // 滚到消息列表底部，确保 TurnScrubber 与「重做这条回复」可见
  await page.evaluate(() => {
    const sc = document.querySelector('[data-chat-scroll]');
    if (sc) sc.scrollTop = sc.scrollHeight;
  });
  await page.waitForTimeout(250);

  const probe = await page.evaluate(() => {
    const rightHandle = document.querySelector('[data-testid="chat-width-handle-right"]');
    const retryBtn = Array.from(document.querySelectorAll('button')).find((b) => /重做这条回复/.test(b.textContent || ''));
    if (!rightHandle || !retryBtn) return { missing: true, hasHandle: Boolean(rightHandle), hasRetry: Boolean(retryBtn) };
    const hb = rightHandle.getBoundingClientRect();
    const rb = retryBtn.getBoundingClientRect();
    // 测按钮右端向内 4px 处的命中元素
    const hit = document.elementFromPoint(rb.right - 4, rb.top + rb.height / 2);
    const blockedByHandle = Boolean(hit && (hit === rightHandle || rightHandle.contains(hit)));
    return {
      missing: false,
      handleLeft: Math.round(hb.left),
      btnRight: Math.round(rb.right),
      blockedByHandle,
    };
  });
  expect(probe.missing, '应同时存在右隐形拖柄与「重做这条回复」按钮').toBe(false);
  expect(probe.blockedByHandle, `右隐形拖柄(left=${probe.handleLeft})不得覆盖「重做这条回复」(right=${probe.btnRight})并拦截点击`).toBe(false);
});

test('T4 【复现-重要】6 分屏 288px 窄窗格下，输入框工具栏按钮 SVG 不得溢出按钮右缘，未聚焦空分屏不误写「已高亮为当前」，且横滚态拖拽分隔条可调宽', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openDemoSession(page);

  // 切至 6 分屏
  const splitBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /分屏/ }).first();
  await splitBtn.click();
  const dlg = page.getByRole('dialog').filter({ hasText: '分屏数量' }).first();
  await expect(dlg).toBeVisible({ timeout: 5_000 });
  await dlg.getByRole('button', { name: '6', exact: true }).click();
  await page.waitForTimeout(300);

  // 1) 未聚焦空窗格（pane index 1..5）不得误显示「（此栏已高亮为当前）」
  const wrongHighlightText = await page.evaluate(() => {
    const unfocused = Array.from(document.querySelectorAll('[data-testid="pane"][data-pane-focused="0"]'));
    return unfocused.filter((el) => /此栏已高亮为当前/.test(el.textContent || '')).length;
  });
  expect(wrongHighlightText, '未聚焦空分屏不得误写「此栏已高亮为当前」').toBe(0);

  // 2) 检查第 1 屏与第 6 屏输入框工具栏按钮：内部 SVG 不得超出所属按钮右缘 > 2px
  const overflowIcons = await page.evaluate(() => {
    const bad = [];
    const btns = Array.from(document.querySelectorAll('[data-testid="pane"] [data-cgui="composer"] button, [data-testid="pane"] [data-testid="project-selector"]'));
    for (const btn of btns) {
      const br = btn.getBoundingClientRect();
      if (br.width < 1 || br.height < 1) continue;
      for (const svg of btn.querySelectorAll('svg')) {
        const sr = svg.getBoundingClientRect();
        if (sr.width < 1) continue;
        if (sr.right > br.right + 2 || sr.left < br.left - 2) {
          bad.push({ text: (btn.textContent || '').trim().slice(0, 20), btnW: Math.round(br.width), svgRightOverflow: Math.round(sr.right - br.right) });
        }
      }
    }
    return bad;
  });
  expect(overflowIcons, `288px 窄分屏输入框按钮内部 SVG 不得溢出按钮边框: ${JSON.stringify(overflowIcons)}`).toEqual([]);

  // 3) 横滚态下向右拖动第 1 条分屏分隔条 100px，第 1 屏宽度应确实增大
  await dismissOverlays(page);
  const readPane0W = () => page.evaluate(() => {
    const p = document.querySelector('[data-testid="pane"][data-pane-index="0"]');
    return p ? Math.round(p.getBoundingClientRect().width) : 0;
  });
  const beforeW = await readPane0W();
  const handle = page.locator('[data-cgui-pane-split] .cgui-resizer').first();
  await expect(handle).toBeVisible();
  const hbox = await handle.boundingBox();
  await page.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
  await page.mouse.down();
  await page.mouse.move(hbox.x + hbox.width / 2 + 100, hbox.y + hbox.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const afterW = await readPane0W();
  expect(afterW - beforeW, `6 分屏横滚态右拖第 1 条分隔条应增大第 1 屏宽度（before=${beforeW}, after=${afterW}）`).toBeGreaterThanOrEqual(40);
});

test('T5 【复现-轻微】皮肤卡片「内置」标签不折成两行竖排、260px 窄用量面板长域名不溢出视口', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openDemoSession(page);

  // 1) 检查主题 → 皮肤页签下「内置」标签保持单行
  await page.locator('[data-cgui="theme-btn"]').first().click();
  await page.getByRole('tab', { name: '皮肤' }).first().click();
  await page.waitForTimeout(200);
  const wrappedBadges = await page.evaluate(() => {
    const spans = Array.from(document.querySelectorAll('span')).filter((s) => (s.textContent || '').trim() === '内置');
    return spans.filter((s) => s.getBoundingClientRect().height > 24).map((s) => Math.round(s.getBoundingClientRect().height));
  });
  expect(wrappedBadges, '皮肤卡片「内置」标签应单行显示，不得折成两行竖排').toEqual([]);
  await page.keyboard.press('Escape');

  // 2) 检查右侧「用量」面板在最窄 260px 宽度下长域名不溢出面板右缘
  await page.locator('aside').getByRole('button', { name: '用量', exact: true }).first().click();
  const shell = page.locator('[data-testid="right-panel-shell"]');
  await expect(shell).toBeVisible({ timeout: 5_000 });
  const resizer = page.locator('[title*="拖动调节功能面板宽度"]').first();
  const rbox = await resizer.boundingBox();
  await page.mouse.move(rbox.x + rbox.width / 2, rbox.y + rbox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rbox.x + rbox.width / 2 + 200, rbox.y + rbox.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(200);

  const overflowLinks = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="right-panel-shell"]');
    if (!panel) return [];
    const pr = panel.getBoundingClientRect();
    return Array.from(panel.querySelectorAll('a')).filter((a) => {
      const ar = a.getBoundingClientRect();
      return ar.width > 0 && ar.right > pr.right + 4;
    }).map((a) => ({ text: a.textContent?.trim(), overflow: Math.round(a.getBoundingClientRect().right - pr.right) }));
  });
  expect(overflowLinks, `260px 窄用量面板内链接不得向右溢出: ${JSON.stringify(overflowLinks)}`).toEqual([]);
});
