import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, expandProjectAndOpenSplit } from './helpers/harness.mjs';

test.describe('r380 记忆/Agent 编辑区高度撑满与分屏单会话独立 Provider 模型目录', () => {
  let srv;
  let ws;
  let sessA;
  let sessB;
  let provAId;
  let provBId;

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r380' });
    ws = srv.createWorkspace('ws-r380-demo');
    sessA = srv.writeSession(ws, { title: 'R380 会话甲' });
    sessB = srv.writeSession(ws, { title: 'R380 会话乙' });

    const rA = await srv.createCustomProvider({
      name: 'R380ProviderAlpha',
      type: 'anthropic',
      baseURL: 'https://alpha.r380.invalid',
      apiKey: 'sk-r380-alpha-key',
      models: ['alpha-model-1', 'alpha-model-2'],
      defaultModel: 'alpha-model-1',
    });
    expect(rA.status, `创建 Provider Alpha 须成功: ${rA.text}`).toBe(200);
    provAId = rA.json?.provider?.id || rA.json?.id;

    const rB = await srv.createCustomProvider({
      name: 'R380ProviderBeta',
      type: 'anthropic',
      baseURL: 'https://beta.r380.invalid',
      apiKey: 'sk-r380-beta-key',
      models: ['beta-model-x', 'beta-model-y'],
      defaultModel: 'beta-model-x',
    });
    expect(rB.status, `创建 Provider Beta 须成功: ${rB.text}`).toBe(200);
    provBId = rB.json?.provider?.id || rB.json?.id;

    // 全局默认切到 Provider Alpha
    const sw = await srv.api('POST', '/api/provider/switch', { id: provAId });
    expect(sw.status, `全局切换到 Provider Alpha 须成功: ${sw.text}`).toBe(200);
  });

  test.afterAll(async () => {
    await srv?.cleanup();
  });

  test('T01 [新行为] 设置「会话与记忆」CLAUDE.md 编辑框撑满且保存栏贴底无大片空白，「自定义 Agent」容器同治', async ({ page }) => {
    await bootApp(page, srv.base);

    await page.locator('[data-cgui="settings-btn"]').first().click();
    await page.getByTestId('settings-tab-memory').click();

    const memCard = page.locator('#set-memory');
    await expect(memCard).toBeVisible({ timeout: 8_000 });
    await memCard.scrollIntoViewIfNeeded();

    const textarea = memCard.locator('textarea').first();
    await expect(textarea).toBeVisible({ timeout: 8_000 });
    await expect(textarea).toHaveValue(/第 1 行：测试全局 CLAUDE\.md/, { timeout: 8_000 });

    const saveBtn = memCard.getByRole('button', { name: '保存' }).first();
    await expect(saveBtn).toBeVisible({ timeout: 8_000 });

    const cardBox = await memCard.boundingBox();
    const taBox = await textarea.boundingBox();
    const saveBox = await saveBtn.boundingBox();
    expect(cardBox && taBox && saveBox).toBeTruthy();

    // 原 Bug：textarea 塌陷到 ~50px，保存栏下方留白 > 180px
    expect(taBox.height, `CLAUDE.md 编辑框高度须 >= 200px（实际 ${Math.round(taBox.height)}px）`).toBeGreaterThanOrEqual(200);
    const gapBelowSave = (cardBox.y + cardBox.height) - (saveBox.y + saveBox.height);
    expect(gapBelowSave, `保存按钮下方不得存在大片死空白（实际留白 ${Math.round(gapBelowSave)}px）`).toBeLessThanOrEqual(28);

    // 同步核对「自定义 Agent」卡片外层具备明确高度 + flex-col 撑满布局
    await page.getByTestId('settings-tab-agents').click();
    const agentsCard = page.locator('#set-agents');
    await expect(agentsCard).toBeVisible({ timeout: 8_000 });
    const agentsFlex = await agentsCard.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { display: cs.display, flexDirection: cs.flexDirection, height: el.getBoundingClientRect().height };
    });
    expect(agentsFlex.display).toBe('flex');
    expect(agentsFlex.flexDirection).toBe('column');
    expect(agentsFlex.height).toBeGreaterThanOrEqual(400);
  });

  test('T02 [新行为] 分屏下仅会话乙绑定 Provider Beta：其模型下拉仅展示 Beta 模型且切换后不被全局白名单回退，会话甲不受影响', async ({ page }) => {
    await bootApp(page, srv.base);
    const panes = await expandProjectAndOpenSplit(page, sessA.title, sessB.title);
    const paneA = panes.nth(0);
    const paneB = panes.nth(1);

    // 会话乙切为独立服务商 R380ProviderBeta
    const trigB = paneB.getByTestId('session-provider-trigger');
    await expect(trigB).toBeVisible({ timeout: 8_000 });
    await trigB.click();
    await page.getByRole('option', { name: /R380ProviderBeta/ }).first().click();
    await expect(trigB).toContainText(/R380ProviderBeta/, { timeout: 8_000 });

    // 会话甲仍跟随全局，保持 Alpha 模型
    await expect(paneA.getByTestId('session-provider-trigger')).toContainText(/跟随全局/);
    const modelBtnA = paneA.locator('[data-cgui="model-selector"] button').first();
    await expect(modelBtnA).toContainText('alpha-model-1', { timeout: 8_000 });

    // 打开会话乙的模型选择器：顶条徽标与候选模型列表必须来自 R380ProviderBeta
    const modelBtnB = paneB.locator('[data-cgui="model-selector"] button').first();
    await modelBtnB.click();
    await page.getByTestId('model-picker-row').click();
    const submenu = page.getByTestId('model-submenu');
    await expect(submenu).toBeVisible({ timeout: 8_000 });
    await expect(submenu).toContainText('R380ProviderBeta');
    await expect(submenu.getByRole('button', { name: /beta-model-x/ })).toBeVisible();
    await expect(submenu.getByRole('button', { name: /beta-model-y/ })).toBeVisible();
    await expect(submenu.getByRole('button', { name: /alpha-model-2/ })).toHaveCount(0);

    // 选中 beta-model-y：会话乙按钮应稳定显示 beta-model-y，会话甲仍为 alpha-model-1
    await submenu.getByRole('button', { name: /beta-model-y/ }).click();
    await page.keyboard.press('Escape');
    await expect(modelBtnB).toContainText('beta-model-y', { timeout: 6_000 });
    await expect(modelBtnA).toContainText('alpha-model-1', { timeout: 6_000 });
  });

  test('T03 [新行为] 独立绑定会话发送消息时，请求体携带本会话所选 Beta 模型，不被全局 Alpha 白名单误杀', async ({ page }) => {
    // 确保会话乙已绑定 Beta
    expect((await srv.api('PUT', `/api/sessions/${sessB.sid}/provider`, { providerId: provBId })).status).toBe(200);

    const chatPosts = [];
    await page.route('**/api/chat', async (route) => {
      const body = route.request().postDataJSON?.() || {};
      chatPosts.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, skippedByTest: true }),
      });
    });

    await bootApp(page, srv.base);
    const panes = await expandProjectAndOpenSplit(page, sessA.title, sessB.title);
    const paneB = panes.nth(1);

    await expect(paneB.getByTestId('session-provider-trigger')).toContainText(/R380ProviderBeta/, { timeout: 8_000 });
    const modelBtnB = paneB.locator('[data-cgui="model-selector"] button').first();
    await modelBtnB.click();
    await page.getByTestId('model-picker-row').click();
    await page.getByTestId('model-submenu').getByRole('button', { name: /beta-model-y/ }).click();
    await page.keyboard.press('Escape');
    await expect(modelBtnB).toContainText('beta-model-y', { timeout: 6_000 });

    const inputB = paneB.locator('[data-cgui="composer-input"]').first();
    await inputB.fill('验证独立 Provider 模型发送');
    await inputB.press('Enter');

    await expect.poll(() => chatPosts.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);
    const lastPost = chatPosts.at(-1);
    expect(lastPost.sessionId).toBe(sessB.sid);
    expect(lastPost.model, '发给独立绑定会话的请求体 model 必须为 beta-model-y').toBe('beta-model-y');
  });

  test('T04 [相邻回归] 恢复「跟随全局」后，会话乙模型列表切回全局 Alpha 候选且不串染会话甲', async ({ page }) => {
    expect((await srv.api('PUT', `/api/sessions/${sessB.sid}/provider`, { providerId: provBId })).status).toBe(200);

    await bootApp(page, srv.base);
    const panes = await expandProjectAndOpenSplit(page, sessA.title, sessB.title);
    const paneA = panes.nth(0);
    const paneB = panes.nth(1);

    const trigB = paneB.getByTestId('session-provider-trigger');
    await expect(trigB).toContainText(/R380ProviderBeta/, { timeout: 8_000 });
    await trigB.click();
    await page.getByRole('option', { name: /^跟随全局$/ }).first().click();
    await expect(trigB).toContainText(/跟随全局/, { timeout: 8_000 });

    const modelBtnB = paneB.locator('[data-cgui="model-selector"] button').first();
    await modelBtnB.click();
    await page.getByTestId('model-picker-row').click();
    const submenu = page.getByTestId('model-submenu');
    await expect(submenu.getByRole('button', { name: /alpha-model-1/ })).toBeVisible({ timeout: 8_000 });
    await expect(submenu.getByRole('button', { name: /alpha-model-2/ })).toBeVisible({ timeout: 8_000 });
    await page.keyboard.press('Escape');

    await expect(paneA.locator('[data-cgui="model-selector"] button').first()).toContainText('alpha-model-1');
  });
});
