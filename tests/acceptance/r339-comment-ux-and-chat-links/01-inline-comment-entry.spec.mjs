// r339 黑盒验收（一）：放大行内评论入口（T01–T04，精确对应 B01–B04）
// 依据：.devflow/r339-comment-ux-and-chat-links-接口.md（§1.1, B01–B04）
import {
  test,
  expect,
  openSession,
  openFilesPanel,
  openFileInExplorer,
  openArtifactsPanel,
  chatTextarea,
  rightPanel,
  parseCssRgba,
  sampleElementColorAndBox,
  selectTextInElement,
} from './helpers/ui.mjs';

test('T01 [B01] 代码行首 22×22px 主题实底圆角 + 按钮、不遮挡代码与单条直填/加入批注（文件浏览器 + 产物抽屉源码）', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  const initialUserBubbles = await page.locator('.chat-user-bubble').count();

  // 1) 文件浏览器打开 src/sample.js，悬停第 3 行
  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'sample.js');

  const line3 = rightPanel(page).locator('[data-comment-line="3"]').first();
  await expect(line3, '代码预览须渲染 [data-comment-line="3"]').toBeVisible({ timeout: 10_000 });
  await line3.hover();

  const btn3 = line3.locator('[data-testid="code-line-comment-btn"]').first();
  await expect(btn3, '悬停第 3 行后行首须显现公开锚点 [data-testid="code-line-comment-btn"]').toBeVisible({ timeout: 6_000 });
  await expect(btn3, '代码行首 + 按钮须保留 aria-label="添加评论"').toHaveAttribute('aria-label', '添加评论');

  const style3 = await sampleElementColorAndBox(btn3);
  expect(
    Math.abs(style3.rect.width - 22),
    `代码行首 + 按钮宽度应为 22px（允许 ±1.5px），实测 ${style3.rect.width}px`,
  ).toBeLessThanOrEqual(1.5);
  expect(
    Math.abs(style3.rect.height - 22),
    `代码行首 + 按钮高度应为 22px（允许 ±1.5px），实测 ${style3.rect.height}px`,
  ).toBeLessThanOrEqual(1.5);

  const bg3 = parseCssRgba(style3.bg);
  expect(bg3.a, `代码行首 + 按钮须带主题色实底，实测背景=${style3.bg}`).toBeGreaterThanOrEqual(0.8);
  expect(style3.borderRadius, `代码行首 + 按钮须带圆角，实测 borderRadius=${style3.borderRadius}`).toBeGreaterThan(0);

  // 验证与行号垂直对齐且不遮挡代码正文
  const overlapInfo = await line3.evaluate((row) => {
    const btn = row.querySelector('[data-testid="code-line-comment-btn"]');
    if (!btn) return { ok: false, reason: 'missing-btn' };
    const bRect = btn.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let codeRect = null;
    while (walker.nextNode()) {
      const tn = walker.currentNode;
      if ((tn.nodeValue || '').includes('const valid')) {
        const range = document.createRange();
        range.selectNodeContents(tn);
        codeRect = range.getBoundingClientRect();
        break;
      }
    }
    const rowMidY = rowRect.top + rowRect.height / 2;
    const btnMidY = bRect.top + bRect.height / 2;
    return {
      ok: true,
      verticalDelta: Math.abs(btnMidY - rowMidY),
      overlapsCode: codeRect ? bRect.right > codeRect.left + 2 : false,
      btnRight: bRect.right,
      codeLeft: codeRect ? codeRect.left : null,
    };
  });
  expect(overlapInfo.ok).toBe(true);
  expect(overlapInfo.verticalDelta, '行首 + 按钮应与代码行垂直居中对齐').toBeLessThanOrEqual(6);
  expect(
    overlapInfo.overlapsCode,
    `行首 + 按钮不得遮挡代码正文（btnRight=${overlapInfo.btnRight}, codeLeft=${overlapInfo.codeLeft}）`,
  ).toBe(false);

  // 点击第 3 行 + 按钮 -> 展开原位评论框，提交「加入批注」
  await btn3.click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input, '点击行首 + 按钮须展开原位评论框').toBeVisible({ timeout: 6_000 });
  await input.fill('B01_第三行加入批注验证');
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(page.locator('[data-testid="inline-comments-summary"]').first()).toContainText(/1\s*条评论/);

  // 第 4 行使用「直接填入」-> 立即进入聚焦聊天输入框且绝不自动发送
  const line4 = rightPanel(page).locator('[data-comment-line="4"]').first();
  await line4.hover();
  await line4.locator('[data-testid="code-line-comment-btn"]').first().click();
  await expect(input).toBeVisible();
  await input.fill('B01_第四行直接填入验证');
  await page.getByRole('button', { name: /直接填入/ }).first().click();
  await expect(input).toBeHidden();

  const ta = chatTextarea(page);
  await expect(ta).toHaveValue(/sample\.js/);
  await expect(ta).toHaveValue(/L4/);
  await expect(ta).toHaveValue(/B01_第四行直接填入验证/);
  expect(await page.locator('.chat-user-bubble').count(), '单条直填绝不得自动发送消息').toBe(initialUserBubbles);

  // 2) 产物抽屉源码视图同样具备 22×22px [data-testid="code-line-comment-btn"]
  const artPanel = await openArtifactsPanel(page);
  await artPanel.getByText('design-spec.md', { exact: false }).first().click();
  const codeTab = artPanel.getByRole('button', { name: /^源码$/ }).first();
  await expect(codeTab).toBeVisible({ timeout: 8_000 });
  await codeTab.click();

  const artLine3 = artPanel.locator('[data-comment-line="3"]').first();
  await expect(artLine3).toBeVisible({ timeout: 8_000 });
  await artLine3.hover();
  const artBtn3 = artLine3.locator('[data-testid="code-line-comment-btn"]').first();
  await expect(artBtn3, '产物抽屉源码视图须具备公开锚点 [data-testid="code-line-comment-btn"]').toBeVisible({ timeout: 6_000 });
  const artStyle = await sampleElementColorAndBox(artBtn3);
  expect(Math.abs(artStyle.rect.width - 22), `产物源码 + 按钮宽应为 22px，实测 ${artStyle.rect.width}`).toBeLessThanOrEqual(1.5);
  expect(Math.abs(artStyle.rect.height - 22), `产物源码 + 按钮高应为 22px，实测 ${artStyle.rect.height}`).toBeLessThanOrEqual(1.5);
});

test('T02 [B02] 多行范围评论兼容：第 3 行 + 后 Shift 点击第 6 行高亮 L3-L6 并正确回填不自动发送', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  const initialUserBubbles = await page.locator('.chat-user-bubble').count();

  await openFilesPanel(page);
  await openFileInExplorer(page, 'src', 'sample.js');

  const panel = rightPanel(page);
  const line3 = panel.locator('[data-comment-line="3"]').first();
  const line6 = panel.locator('[data-comment-line="6"]').first();
  await expect(line3).toBeVisible({ timeout: 10_000 });
  await expect(line6).toBeVisible({ timeout: 10_000 });

  // 先点第 3 行 + 按钮，再按住 Shift 点击第 6 行 + 按钮
  await line3.hover();
  await line3.locator('[data-testid="code-line-comment-btn"]').first().click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input).toBeVisible({ timeout: 6_000 });

  await line6.hover();
  const btn6 = line6.locator('[data-testid="code-line-comment-btn"]').first();
  if (await btn6.isVisible().catch(() => false)) {
    await btn6.click({ modifiers: ['Shift'] });
  } else {
    await line6.click({ modifiers: ['Shift'] });
  }

  // 应显示 L3-L6 范围标签，且第 3–6 行呈现区间选中高亮
  await expect(panel, '多行评论框应展示 L3-L6 范围标签').toContainText(/L3\s*[-–]\s*L?6/);
  const rangeHighlighted = await panel.evaluate(() => {
    const bgs = [3, 4, 5, 6].map((n) => {
      const el = document.querySelector(`[data-comment-line="${n}"]`);
      if (!el) return null;
      return {
        n,
        bg: getComputedStyle(el).backgroundColor,
        attr: el.getAttribute('data-selected') || el.getAttribute('data-in-range') || el.className,
      };
    });
    const line1 = document.querySelector('[data-comment-line="1"]');
    const bg1 = line1 ? getComputedStyle(line1).backgroundColor : '';
    const highlightedCount = bgs.filter((x) => x && (x.bg !== bg1 || /select|range|highlight|active/i.test(String(x.attr)))).length;
    return { highlightedCount, bgs, bg1 };
  });
  expect(rangeHighlighted.highlightedCount, '第 3 至第 6 行须呈现多行区间高亮').toBeGreaterThanOrEqual(4);

  await input.fill('B02_检查第3到6行金额计算舍入逻辑');
  await input.press('Enter');
  await expect(input).toBeHidden();

  const ta = chatTextarea(page);
  await ta.fill('');
  await page.getByRole('button', { name: /回填到输入框/ }).first().click();

  const filled = await ta.inputValue();
  expect(filled, '回填内容须包含文件名 sample.js').toContain('sample.js');
  expect(filled, '回填内容须包含 L3-L6 行号范围').toMatch(/L3\s*[-–]\s*L?6/);
  expect(filled, '回填内容须包含多行代码段').toContain('const valid');
  expect(filled, '回填内容须包含第 6 行代码').toContain('return rounded');
  expect(filled, '回填内容须包含用户评语').toContain('B02_检查第3到6行金额计算舍入逻辑');
  expect(await page.locator('.chat-user-bubble').count(), '回填到输入框绝不得自动发送').toBe(initialUserBubbles);
});

test('T03 [B03] 划选文本大号主题实底「+ 评论」浮动按钮与视口/面板边界防溢出', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'docs', 'guide.md');

  const panel = rightPanel(page);
  const topHeading = panel.getByText(/顶部第一行用于边缘划选测试的长标题/).first();
  await expect(topHeading, 'docs/guide.md 渲染预览首行标题须可见').toBeVisible({ timeout: 10_000 });

  // 1) 在靠近面板顶部边缘处划选非空文本 -> 浮出醒目主题实底大号「+ 评论」按钮且不溢出视口与面板边界
  await selectTextInElement(topHeading);
  const trigger = page.locator('[data-testid="selection-comment-trigger"]').first();
  await expect(trigger, '划选非空文本后须浮出 [data-testid="selection-comment-trigger"]').toBeVisible({ timeout: 6_000 });
  await expect(trigger, '浮动按钮须展示「+ 评论」文案').toContainText(/\+.*评论|评论/);

  const triggerStyle = await sampleElementColorAndBox(trigger);
  const triggerBg = parseCssRgba(triggerStyle.bg);
  const effectiveCanvasBgStr = await panel.evaluate((el) => {
    const cvs = document.createElement('canvas');
    cvs.width = 1; cvs.height = 1;
    const ctx = cvs.getContext('2d');
    const norm = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0,0,0,0)';
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    for (let cur = el; cur; cur = cur.parentElement) {
      const [r, g, b, a] = norm(getComputedStyle(cur).backgroundColor);
      if (a > 0.9) return `rgba(${r}, ${g}, ${b}, ${a.toFixed(4)})`;
    }
    const [r, g, b, a] = norm(getComputedStyle(document.body).backgroundColor);
    return `rgba(${r}, ${g}, ${b}, ${a.toFixed(4)})`;
  });
  const canvasBg = parseCssRgba(effectiveCanvasBgStr);
  const bgDist = Math.hypot(triggerBg.r - canvasBg.r, triggerBg.g - canvasBg.g, triggerBg.b - canvasBg.b);
  expect(triggerBg.a, `「+ 评论」浮动按钮须为主题实底背景，实测 ${triggerStyle.bg}`).toBeGreaterThanOrEqual(0.8);
  expect(
    bgDist,
    `「+ 评论」浮动按钮须为主题色实底（显著区别于面板画布底色），实测 btn=${triggerStyle.bg} vs canvas=${effectiveCanvasBgStr} (dist=${bgDist.toFixed(1)})`,
  ).toBeGreaterThanOrEqual(40);
  expect(triggerStyle.rect.height, `大号「+ 评论」浮动按钮高度须 ≥ 26px，实测 ${triggerStyle.rect.height}px`).toBeGreaterThanOrEqual(26);

  const vp = page.viewportSize();
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(triggerStyle.rect.left, '浮动按钮左边缘不得溢出视口左侧').toBeGreaterThanOrEqual(0);
  expect(triggerStyle.rect.top, '浮动按钮顶边缘不得溢出视口顶部').toBeGreaterThanOrEqual(0);
  expect(triggerStyle.rect.right, '浮动按钮右边缘不得溢出视口右侧').toBeLessThanOrEqual(vp.width + 1);
  expect(triggerStyle.rect.bottom, '浮动按钮底边缘不得溢出视口底部').toBeLessThanOrEqual(vp.height + 1);
  expect(triggerStyle.rect.left, '浮动按钮左边缘须位于右侧面板边界内').toBeGreaterThanOrEqual(panelBox.x - 2);
  expect(triggerStyle.rect.right, '浮动按钮右边缘须位于右侧面板边界内').toBeLessThanOrEqual(panelBox.x + panelBox.width + 2);

  // 2) 在靠近右边缘的文本处划选 -> 同样自动避让防溢出，点击弹出「选段」评论框
  const rightEdgePara = panel.getByText(/END_RIGHT_1/).first();
  await rightEdgePara.scrollIntoViewIfNeeded();
  await rightEdgePara.evaluate((node) => {
    const text = node.textContent || '';
    const idx = text.indexOf('END_RIGHT_1');
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const tn = walker.currentNode;
      const pos = (tn.nodeValue || '').indexOf('END_RIGHT_1');
      if (pos >= 0) {
        const range = document.createRange();
        range.setStart(tn, pos);
        range.setEnd(tn, pos + 'END_RIGHT_1'.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return idx;
      }
    }
    return -1;
  });
  await expect(trigger).toBeVisible({ timeout: 6_000 });
  const rightBox = (await sampleElementColorAndBox(trigger)).rect;
  expect(rightBox.right, '右边缘划选时浮动按钮不得溢出右侧视口边界').toBeLessThanOrEqual(vp.width + 1);
  expect(rightBox.right, '右边缘划选时浮动按钮不得溢出面板右侧边界').toBeLessThanOrEqual(panelBox.x + panelBox.width + 2);

  await trigger.click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input, '点击「+ 评论」后须弹出选段评论框').toBeVisible({ timeout: 6_000 });
  await expect(panel, '评论框上下文应标明「选段」来源').toContainText(/选段|END_RIGHT_1/);
});

test('T04 [B04] 浮动「+ 评论」按钮滚动出视口、点击区外、Esc 优雅退场不穿透关面板与 IME 组字态 Esc 保护', async ({ page }) => {
  await openSession(page, 'R339_SESSION_MAIN');
  await openFilesPanel(page);
  await openFileInExplorer(page, 'docs', 'guide.md');

  const panel = rightPanel(page);
  const targetPara = panel.getByText(/R339_TOP_EDGE_SELECT_TEXT/).first();
  await expect(targetPara).toBeVisible({ timeout: 10_000 });
  const trigger = page.locator('[data-testid="selection-comment-trigger"]').first();

  // 1) 滚动使选区离开可视区域 -> 浮动按钮自动收起隐藏
  await selectTextInElement(targetPara);
  await expect(trigger).toBeVisible({ timeout: 6_000 });
  await panel.evaluate((root) => {
    const scrollers = [root, ...root.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 80);
    for (const sc of scrollers) {
      sc.scrollTop = sc.scrollHeight;
      sc.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
  });
  await expect(trigger, '选区滚动离开视口后浮动按钮须自动隐藏').toBeHidden({ timeout: 5_000 });

  // 滚回顶部准备后续场景
  await panel.evaluate((root) => {
    const scrollers = [root, ...root.querySelectorAll('*')].filter((el) => el.scrollHeight > el.clientHeight + 80);
    for (const sc of scrollers) sc.scrollTop = 0;
  });
  await expect(targetPara).toBeVisible();

  // 2) 点击面板外部空白 -> 浮动按钮自动隐藏
  await selectTextInElement(targetPara);
  await expect(trigger).toBeVisible({ timeout: 6_000 });
  const msgArea = page.locator('[data-cgui="message-list"], main').first();
  const msgBox = await msgArea.boundingBox();
  expect(msgBox).not.toBeNull();
  await page.mouse.click(msgBox.x + 24, msgBox.y + 24);
  await expect(trigger, '点击外部区域后浮动按钮须自动收起').toBeHidden({ timeout: 5_000 });

  // 3) 按普通 Esc 键 -> 浮动按钮隐藏且绝不穿透关闭右侧面板
  await selectTextInElement(targetPara);
  await expect(trigger).toBeVisible({ timeout: 6_000 });
  await page.keyboard.press('Escape');
  await expect(trigger, '按 Esc 键后浮动按钮须自动收起').toBeHidden({ timeout: 5_000 });
  await expect(panel, '按 Esc 收起浮动按钮时绝不得穿透关闭右侧面板').toBeVisible();

  // 4) 点开评论框后输入法组字态 Esc（isComposing: true / keyCode: 229）不得误关评论框
  await selectTextInElement(targetPara);
  await expect(trigger).toBeVisible({ timeout: 6_000 });
  await trigger.click();
  const input = page.locator('[data-testid="inline-comment-input"]').first();
  await expect(input).toBeVisible({ timeout: 6_000 });
  await input.fill('IME_组字草稿保护');
  await input.evaluate((el) => {
    const ev = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 229 });
    el.dispatchEvent(ev);
  });
  await page.waitForTimeout(200);
  await expect(input, '输入法组字态按 Esc 取消候选词时不得误关评论框').toBeVisible();
  await expect(input).toHaveValue('IME_组字草稿保护');

  // 非组字态普通 Esc 才关闭评论框且右侧面板保持打开
  await input.press('Escape');
  await expect(input).toBeHidden({ timeout: 5_000 });
  await expect(panel, '普通 Esc 关闭评论框后右侧面板仍须保持打开').toBeVisible();
});
