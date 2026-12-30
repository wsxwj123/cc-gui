// r338 黑盒验收（六）：Playwright UI — 外网画布 1A 悬停/划选脱敏评论、攒批保留、本地回归与 cgui:open-in-browser（T24–T28）
// 依据：.devflow/r338-unified-embedded-browser-接口.md（§4.2, §4.3, §5）
// 支持默认 Chromium 与 R338_BROWSER=webkit。
import {
  bootApp,
  ensureChatTextareaVisible,
  ensureFrontendBuilt,
  expect,
  openUnifiedBrowserPanel,
  seedWorkspace,
  startUiServer,
  test,
  waitForCanvasRendered,
} from './helpers/ui-helpers.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

test('T24 [UI·外网画布 1A 悬停/划选 24×24px + 按钮、评论浮层 IME 守卫、密码脱敏与单条直填绝不自动发送]（§4.3）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t24-canvas-1a' });
  const target = await createTargetServer();

  try {
    await seedWorkspace(srv);
    await bootApp(page, srv, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 560 }) },
    });

    let chatPostCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/chat(\b|\/)/.test(req.url())) chatPostCount += 1;
    });

    const chatBox = await ensureChatTextareaVisible(page);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    await page.waitForTimeout(300);

    // 1) 开启标注开关 [data-testid="browser-annotation-toggle"]
    const annToggle = panel.locator('[data-testid="browser-annotation-toggle"]').first();
    await expect(annToggle, '须提供 [data-testid="browser-annotation-toggle"]').toBeVisible({ timeout: 10_000 });
    await annToggle.click();

    const box = await canvas.boundingBox();
    expect(box && box.width >= 260 && box.height >= 280).toBe(true);

    // 2) 悬停按钮元素 -> 浮现 24×24px 醒目 + 按钮 [data-testid="mb-canvas-hover-plus"]
    await page.mouse.move(box.x + 100, box.y + 56);
    const plusBtn = panel.locator('[data-testid="mb-canvas-hover-plus"]').first();
    await expect(plusBtn, '悬停画布元素须浮出 [data-testid="mb-canvas-hover-plus"]').toBeVisible({ timeout: 8_000 });
    const plusBox = await plusBtn.boundingBox();
    expect(plusBox.width, '+ 按钮宽度应为约 24px').toBeGreaterThanOrEqual(20);
    expect(plusBox.width, '+ 按钮宽度应为约 24px').toBeLessThanOrEqual(30);
    expect(plusBox.height, '+ 按钮高度应为约 24px').toBeGreaterThanOrEqual(20);
    expect(plusBox.height, '+ 按钮高度应为约 24px').toBeLessThanOrEqual(30);

    // 3) 点击 + 弹出评论浮层 [data-testid="browser-comment-popover"]，测 IME 守卫 + Shift+Enter 换行 + 单条直接填入
    await plusBtn.click();
    const popover = page.locator('[data-testid="browser-comment-popover"]').first();
    await expect(popover, '点击 + 须就地弹出 [data-testid="browser-comment-popover"]').toBeVisible({ timeout: 8_000 });
    const commentInput = popover.locator('[data-testid="browser-comment-input"]').first();
    await expect(commentInput).toBeVisible();

    await commentInput.fill('按钮样式微调');
    // IME 组字态 Enter 不提交、组字态 Esc 不关浮层
    await commentInput.evaluate((el) => {
      const eEnter = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
      Object.defineProperty(eEnter, 'keyCode', { value: 229 });
      el.dispatchEvent(eEnter);
      const eEsc = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
      Object.defineProperty(eEsc, 'keyCode', { value: 229 });
      el.dispatchEvent(eEsc);
    });
    await page.waitForTimeout(150);
    await expect(popover, 'IME 组字 Enter/Esc 均不得提交或关闭评论浮层').toBeVisible();

    // 点击「直接填入输入框」-> 回填主聊天输入框且绝不自动发送
    const fillDirectBtn = popover.getByRole('button', { name: /直接填入输入框/ }).first();
    await expect(fillDirectBtn).toBeVisible();
    await fillDirectBtn.click();

    await expect(chatBox, '单条直接填入须写入主聊天输入框').toHaveValue(/按钮样式微调/, { timeout: 8_000 });
    await page.waitForTimeout(300);
    expect(chatPostCount, '单条直接填入严禁自动触发 POST /api/chat').toBe(0);

    // 4) 悬停密码框 (#pwd-input: left:24, top:228, 240×42 -> 偏移 120, 249) 评论 -> 必须脱敏为 [已隐藏敏感输入]，严禁泄露密码值
    await chatBox.fill('');
    await page.mouse.move(box.x + 120, box.y + 249);
    await expect(plusBtn).toBeVisible({ timeout: 8_000 });
    await plusBtn.click();
    await expect(popover).toBeVisible({ timeout: 8_000 });
    await commentInput.fill('密码框位置确认');
    await fillDirectBtn.click();

    await expect(chatBox).toHaveValue(/密码框位置确认/, { timeout: 8_000 });
    const filledPwdText = await chatBox.inputValue();
    expect(filledPwdText, '敏感密码框摘录须包含脱敏标记 [已隐藏敏感输入]').toContain('[已隐藏敏感输入]');
    expect(filledPwdText, '回填内容严禁包含密码框明文值').not.toContain('CANVAS_UI_SECRET_PWD_987');
    expect(chatPostCount).toBe(0);
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T25 [UI·外网画布攒批 #1..#N 徽章、滚动跟随、switch-mode 重绑定保留、未填关闭确认与打包清空]（§4.3）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t25-batch' });
  const target = await createTargetServer();

  try {
    await seedWorkspace(srv);
    await bootApp(page, srv, {
      seedStorage: { 'cgui-panel-widths': JSON.stringify({ browser: 560 }) },
    });

    let chatPostCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/chat(\b|\/)/.test(req.url())) chatPostCount += 1;
    });

    const chatBox = await ensureChatTextareaVisible(page);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.appLocalhostURL}/interactive`);
    await addrInput.press('Enter');
    const canvas = await waitForCanvasRendered(page, panel, 25_000);
    await page.waitForTimeout(300);

    const annToggle = panel.locator('[data-testid="browser-annotation-toggle"]').first();
    await annToggle.click();

    const box = await canvas.boundingBox();
    const plusBtn = panel.locator('[data-testid="mb-canvas-hover-plus"]').first();
    const popover = page.locator('[data-testid="browser-comment-popover"]').first();
    const commentInput = popover.locator('[data-testid="browser-comment-input"]').first();

    // 1) 连续添加 2 条评论加入攒批评论单（非组字 Enter 加入评论单）
    await page.mouse.move(box.x + 100, box.y + 56);
    await expect(plusBtn).toBeVisible({ timeout: 8_000 });
    await plusBtn.click();
    await expect(popover).toBeVisible({ timeout: 6_000 });
    await commentInput.fill('BATCH_ITEM_ONE');
    await commentInput.press('Enter');
    await expect(popover).toBeHidden({ timeout: 6_000 });

    await page.mouse.move(box.x + 120, box.y + 186);
    await expect(plusBtn).toBeVisible({ timeout: 8_000 });
    await plusBtn.click();
    await expect(popover).toBeVisible({ timeout: 6_000 });
    await commentInput.fill('BATCH_ITEM_TWO');
    await commentInput.press('Enter');
    await expect(popover).toBeHidden({ timeout: 6_000 });

    // 验证 #1、#2 徽章显示，且关闭标注开关后徽章依然保留
    await expect(panel, '应显示 #1 徽章').toContainText('#1');
    await expect(panel, '应显示 #2 徽章').toContainText('#2');
    await annToggle.click(); // 退出标注模式
    await expect(panel, '退出标注模式后已添加的 #1/#2 徽章须保留').toContainText('#1');
    await expect(panel).toContainText('#2');

    // 2) 滚动画布验证徽章跟随位移
    const badge1 = panel.locator('button, [role="button"], span, div').filter({ hasText: /^#1$/ }).first();
    const yBeforeScroll = (await badge1.boundingBox().catch(() => null))?.y ?? null;
    await page.mouse.move(box.x + 150, box.y + 180);
    await page.mouse.wheel(0, 320);
    await page.waitForTimeout(350);
    const yAfterScroll = (await badge1.boundingBox().catch(() => null))?.y ?? null;
    if (yBeforeScroll !== null && yAfterScroll !== null) {
      expect(yAfterScroll, '页面向下滚动后徽章应跟随上移或出界裁切').toBeLessThan(yBeforeScroll);
    }

    // 3) switch-mode 往返（切出独立窗口再收回内嵌画布）-> 依据 tabIdMap 自动保留全部未填评论（r362 收纳进 ⋯ 溢出菜单）
    let popoutBtn = panel.locator('[data-testid="mb-popout-window-btn"]').first();
    if (!(await popoutBtn.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      popoutBtn = page.locator('[data-testid="browser-more-menu"] [data-testid="mb-popout-window-btn"]').first();
    }
    await popoutBtn.click();
    const embedBtn = panel.locator('[data-testid="mb-embed-canvas-btn"]').first();
    await expect(embedBtn).toBeVisible({ timeout: 20_000 });
    await expect(panel, '切出独立窗口后未填评论单须完整保留').toContainText(/2|BATCH_ITEM_ONE/);

    await embedBtn.click();
    await waitForCanvasRendered(page, panel, 25_000);
    await expect(panel, '收回内嵌画布后未填评论单须继续保留').toContainText(/2|BATCH_ITEM_ONE/);

    // 4) 有未填评论时尝试关闭右侧面板 -> 须弹窗确认；点「取消」留驻不关不清空
    const closePanelBtn = page.locator('[data-testid="right-panel-shell"]').getByRole('button', { name: /关闭面板|关闭/ }).first();
    if (await closePanelBtn.isVisible().catch(() => false)) {
      await closePanelBtn.click();
      const confirmDlg = page.getByRole('dialog').last();
      await expect(confirmDlg, '存在未填评论时关闭右侧面板必须弹窗确认').toBeVisible({ timeout: 6_000 });
      await confirmDlg.getByRole('button', { name: /取消/ }).first().click();
      await expect(confirmDlg).toBeHidden({ timeout: 6_000 });
      await expect(panel, '取消关闭确认后浏览器面板须留驻不关闭').toBeVisible();
    }

    // 5) 点击底部汇总条「打包填入输入框」-> 写入主聊天框且不自动发送，确认后清空评论单
    const packBtn = panel.getByRole('button', { name: /打包填入输入框/ }).first();
    await expect(packBtn, '攒批评论单底部须显示「打包填入输入框」').toBeVisible({ timeout: 8_000 });
    await packBtn.click();

    await expect(chatBox).toHaveValue(/BATCH_ITEM_ONE/, { timeout: 8_000 });
    await expect(chatBox).toHaveValue(/BATCH_ITEM_TWO/);
    await page.waitForTimeout(300);
    expect(chatPostCount, '打包填入输入框严禁自动触发 POST /api/chat').toBe(0);
    await expect(packBtn, '确认回填成功后评论单应自动清空').toBeHidden({ timeout: 6_000 });
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T26 [UI·本地直连模式 1A 悬停评论与回填零回归]（§4.2, §4.3）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t26-local-1a' });
  const target = await createTargetServer();

  try {
    await seedWorkspace(srv);
    await bootApp(page, srv);

    let chatPostCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/chat(\b|\/)/.test(req.url())) chatPostCount += 1;
    });

    const chatBox = await ensureChatTextareaVisible(page);
    const panel = await openUnifiedBrowserPanel(page);
    const addrInput = panel.locator('[data-testid="browser-address-input"]').first();
    await addrInput.fill(`${target.baseURL}/page-a`);
    await addrInput.press('Enter');
    await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 15_000 });

    const frame = panel.frameLocator('iframe').first();
    await expect(frame.locator('#btn-a')).toBeVisible({ timeout: 12_000 });

    // 开启统一标注开关
    const annToggle = panel.locator('[data-testid="browser-annotation-toggle"]').first();
    await expect(annToggle).toBeVisible({ timeout: 8_000 });
    await annToggle.click();

    await frame.locator('#btn-a').hover();
    await page.waitForTimeout(200);
    const plusInFrame = frame.getByRole('button', { name: /^\+|添加评论|评论/ }).first();
    if (await plusInFrame.isVisible().catch(() => false)) {
      await plusInFrame.click();
    } else {
      await frame.locator('#btn-a').click();
    }

    const popover = page.locator('[data-testid="browser-comment-popover"]').first();
    await expect(popover, '本地直连模式下点击 + 或元素须弹出统一评论浮层').toBeVisible({ timeout: 8_000 });
    await popover.locator('[data-testid="browser-comment-input"]').first().fill('LOCAL_DIRECT_COMMENT_OK');
    await popover.getByRole('button', { name: /直接填入输入框/ }).first().click();

    await expect(chatBox).toHaveValue(/LOCAL_DIRECT_COMMENT_OK/, { timeout: 8_000 });
    await page.waitForTimeout(250);
    expect(chatPostCount, '本地直连评论回填严禁自动发送消息').toBe(0);
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T27 [UI·跨模块事件 cgui:open-in-browser 安全前置拦截与 mode=local/auto 确定性消费（含面板未挂载自动展开）]（§5）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t27-event-local' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv);

    let managedCalls = 0;
    let previewCalls = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/managed-browser\/(launch|navigate|tabs\/new)/.test(req.url())) managedCalls += 1;
      if (req.method() === 'POST' && /\/api\/web-preview\/session/.test(req.url())) previewCalls += 1;
    });

    // 1) 在右侧面板未挂载（关闭）状态下派发全部非法事件 -> 全部前置拒绝，不发后端受管/预览请求
    const rejectedPayloads = [
      { url: `${target.baseURL}/page-a`, mode: 'invalid-mode' },
      { url: 'about:blank', mode: 'auto' },
      { url: 'javascript:alert(1)', mode: 'auto' },
      { url: 'file:///etc/passwd', mode: 'auto' },
      { url: 'chrome://settings', mode: 'managed' },
      { url: `http://127.0.0.1:${srv.port}/`, mode: 'auto' },
      { url: 'http://0.0.0.0:3000/', mode: 'auto' },
      { url: 'http://localhost:22/', mode: 'auto' },
      { url: `${target.appLocalhostURL}/page-a`, mode: 'local' }, // mode=local 传入非本地直连 URL 绝不回落至受管
      { url: 'https://example.com', mode: 'local' },
    ];
    for (const detail of rejectedPayloads) {
      await page.evaluate((d) => {
        window.dispatchEvent(new CustomEvent('cgui:open-in-browser', { detail: d }));
      }, detail);
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(300);
    expect(managedCalls, '非法 cgui:open-in-browser 与 mode=local 传外网均不得触发受管启动/导航').toBe(0);
    expect(previewCalls, '非法 cgui:open-in-browser 不得触发 web-preview 会话创建').toBe(0);

    // 2) mode: "local" 传入合法本地回环地址 -> 自动展开面板并以 local-direct 加载，不拉起受管 Chrome
    await page.evaluate((url) => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url, mode: 'local', source: 'chat' },
      }));
    }, `${target.baseURL}/page-a`);

    const panel = page.locator('[data-testid="managed-browser-panel"]').first();
    await expect(panel, '面板未挂载时派发 cgui:open-in-browser 须自动展开浏览器面板').toBeVisible({ timeout: 12_000 });
    await expect(panel).toHaveAttribute('data-browser-engine', 'local-direct', { timeout: 12_000 });
    expect(managedCalls, 'mode=local 合法地址不得拉起受管 Chrome').toBe(0);

    // 3) mode: "auto" 传入非本地直连合法地址 -> 自动切换为 managed-canvas 启动并打开
    await page.evaluate((url) => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url, mode: 'auto', source: 'chat' },
      }));
    }, `${target.appLocalhostURL}/page-b`);

    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });
    await waitForCanvasRendered(page, panel, 25_000);
    const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json.tabs;
    expect(tabs.some((t) => t.url.includes('/page-b')), `mode=auto 应导航至 /page-b，实际 ${JSON.stringify(tabs)}`).toBe(true);
  } finally {
    await target.close();
    await srv.stop();
  }
});

test('T28 [UI·跨模块事件 cgui:open-in-browser mode=managed/window 全运行态消费（不误报 MB_MODE_MISMATCH）与过渡态排队不丢事件]（§5）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t28-event-modes' });
  const target = await createTargetServer();

  try {
    await bootApp(page, srv);

    // 1) idle 态连续派发 2 个 mode="managed" 事件（测试过渡态 launching 排队消费不丢事件）
    await page.evaluate(([u1, u2]) => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url: u1, mode: 'managed', newTab: true, source: 'chat' },
      }));
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url: u2, mode: 'managed', newTab: true, source: 'chat' },
      }));
    }, [`${target.appLocalhostURL}/page-a`, `${target.appLocalhostURL}/page-b`]);

    const panel = page.locator('[data-testid="managed-browser-panel"]').first();
    await expect(panel).toBeVisible({ timeout: 15_000 });
    await expect(panel).toHaveAttribute('data-browser-engine', 'managed-canvas', { timeout: 25_000 });

    await expect.poll(async () => {
      const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
      return tabs.some((t) => t.url.includes('/page-a')) && tabs.some((t) => t.url.includes('/page-b'));
    }, { timeout: 25_000, message: '过渡态连续派发的 2 个 managed 事件均应排队消费并打开对应标签页' }).toBe(true);

    const st1 = await srv.api('GET', '/api/managed-browser/status');
    expect(st1.json?.instance?.mode).toBe('embedded');

    // 2) 已处于 embedded 态派发 mode="window" -> 自动切换至 window 模式并打开目标 URL
    await page.evaluate((url) => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url, mode: 'window', newTab: true, source: 'chat' },
      }));
    }, `${target.appLocalhostURL}/interactive`);

    await expect.poll(
      async () => (await srv.api('GET', '/api/managed-browser/status')).json?.instance?.mode,
      { timeout: 25_000, message: 'embedded 态收到 mode="window" 须自动切换至 window 模式' },
    ).toBe('window');
    await expect.poll(async () => {
      const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
      return tabs.some((t) => t.url.includes('/interactive'));
    }, { timeout: 12_000 }).toBe(true);

    // 3) 已处于 window 态派发 mode="managed" -> 直接复用现有独立窗口打开 URL（不切回 embedded，不报 MB_MODE_MISMATCH）
    await page.evaluate((url) => {
      window.dispatchEvent(new CustomEvent('cgui:open-in-browser', {
        detail: { url, mode: 'managed', newTab: true, source: 'chat' },
      }));
    }, `${target.appLocalhostURL}/cookie-page`);

    await expect.poll(async () => {
      const tabs = (await srv.api('GET', '/api/managed-browser/tabs?profileId=default')).json?.tabs || [];
      return tabs.some((t) => t.url.includes('/cookie-page'));
    }, { timeout: 15_000, message: 'window 态收到 mode="managed" 须直接复用独立窗口打开新页' }).toBe(true);

    const st3 = await srv.api('GET', '/api/managed-browser/status');
    expect(st3.json?.instance?.mode, 'window 态收到 mode="managed" 严禁强行切回 embedded').toBe('window');
  } finally {
    await target.close();
    await srv.stop();
  }
});
