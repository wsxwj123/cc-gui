import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, openSingleSession, expandProjectAndOpenSplit } from './helpers/harness.mjs';

test.describe('r381 单会话服务商并入左下角模型选择卡片（服务商 → 模型 → 思考强度）', () => {
  let srv;
  let ws;
  let sessA;
  let sessB;
  let provAId;
  let provBId;

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r381' });
    ws = srv.createWorkspace('ws-r381-demo');
    sessA = srv.writeSession(ws, { title: 'R381 会话甲' });
    sessB = srv.writeSession(ws, { title: 'R381 会话乙' });

    const rA = await srv.createCustomProvider({
      name: 'R381ProviderAlpha',
      type: 'anthropic',
      baseURL: 'https://alpha.r381.invalid',
      apiKey: 'sk-r381-alpha-key',
      models: ['alpha-m1', 'alpha-m2'],
      defaultModel: 'alpha-m1',
    });
    expect(rA.status).toBe(200);
    provAId = rA.json?.provider?.id || rA.json?.id;

    const rB = await srv.createCustomProvider({
      name: 'R381ProviderBeta',
      type: 'anthropic',
      baseURL: 'https://beta.r381.invalid',
      apiKey: 'sk-r381-beta-key',
      models: ['beta-m1', 'beta-m2'],
      defaultModel: 'beta-m1',
    });
    expect(rB.status).toBe(200);
    provBId = rB.json?.provider?.id || rB.json?.id;

    const sw = await srv.api('POST', '/api/provider/switch', { id: provAId });
    expect(sw.status).toBe(200);
  });

  test.afterAll(async () => {
    await srv?.cleanup();
  });

  test('T01 [新行为] 移除窗格顶栏独立服务商下拉，模型卡片升级为「服务商 → 模型 → 思考强度」三行原地下钻', async ({ page }) => {
    await bootApp(page, srv.base);
    await openSingleSession(page, sessA.title);

    // 1. 窗格顶栏 / 手机条不再出现独立 session-provider-trigger
    await expect(page.getByTestId('session-provider-trigger')).toHaveCount(0);
    expect(await page.locator('select').count()).toBe(0);

    // 2. 点击输入框左下角复合模型按钮，验证三行结构与默认值
    const modelBtn = page.locator('[data-cgui="model-selector"] button').first();
    await expect(modelBtn).toBeVisible({ timeout: 8_000 });
    await modelBtn.click();

    const provRow = page.getByTestId('model-provider-row');
    const modelRow = page.getByTestId('model-picker-row');
    const effortRow = page.getByTestId('model-effort-row');

    await expect(provRow).toBeVisible();
    await expect(modelRow).toBeVisible();
    await expect(effortRow).toBeVisible();
    await expect(provRow).toContainText(/跟随全局/);

    // 确认三行顺序为 服务商 → 模型 → 思考强度
    const [bProv, bModel, bEffort] = await Promise.all([
      provRow.boundingBox(),
      modelRow.boundingBox(),
      effortRow.boundingBox(),
    ]);
    expect(bProv.y).toBeLessThan(bModel.y);
    expect(bModel.y).toBeLessThan(bEffort.y);

    // 键盘方向键循环：默认或聚焦服务商后向下依次到达模型与思考强度
    await provRow.focus();
    await page.keyboard.press('ArrowDown');
    await expect(modelRow).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(effortRow).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(provRow).toBeFocused();
  });

  test('T02 [新行为] 分屏下在窗格乙模型卡片选 R381ProviderBeta，自动进入模型列表且仅展示 Beta 模型，不改全局也不串染窗格甲', async ({ page }) => {
    const settingsBefore = fs.readFileSync(srv.settingsPath);
    await bootApp(page, srv.base);
    const panes = await expandProjectAndOpenSplit(page, sessA.title, sessB.title);
    const paneA = panes.nth(0);
    const paneB = panes.nth(1);

    await expect(page.getByTestId('session-provider-trigger')).toHaveCount(0);

    const modelBtnA = paneA.locator('[data-cgui="model-selector"] button').first();
    const modelBtnB = paneB.locator('[data-cgui="model-selector"] button').first();
    await expect(modelBtnA).toContainText('alpha-m1', { timeout: 8_000 });
    await expect(modelBtnB).toContainText('alpha-m1', { timeout: 8_000 });
    await expect(paneA.getByTestId('composer-session-provider-badge')).toHaveCount(0);
    await expect(paneB.getByTestId('composer-session-provider-badge')).toHaveCount(0);

    // 打开窗格乙的模型卡片 → 进入服务商子页 → 选择 R381ProviderBeta
    await modelBtnB.click();
    await page.getByTestId('model-provider-row').click();
    const provSub = page.getByTestId('provider-submenu');
    await expect(provSub).toBeVisible({ timeout: 8_000 });
    await provSub.getByRole('menuitemradio', { name: /R381ProviderBeta/ })
      .or(provSub.getByRole('option', { name: /R381ProviderBeta/ }))
      .first()
      .click();

    // 选完服务商后自动切入 model-submenu 且直接展示 Beta 模型列表
    const modelSub = page.getByTestId('model-submenu');
    await expect(modelSub).toBeVisible({ timeout: 8_000 });
    await expect(modelSub).toContainText('R381ProviderBeta');
    await expect(modelSub.getByRole('button', { name: /beta-m1/ })).toBeVisible();
    await expect(modelSub.getByRole('button', { name: /beta-m2/ })).toBeVisible();
    await expect(modelSub.getByRole('button', { name: /alpha-m2/ })).toHaveCount(0);

    // 选中 beta-m2，退回顶层后验证独立徽标与会话甲不受影响
    await modelSub.getByRole('button', { name: /beta-m2/ }).click();
    await expect(page.getByTestId('model-provider-row')).toContainText('R381ProviderBeta');
    await page.keyboard.press('Escape');

    await expect(modelBtnB).toContainText('beta-m2', { timeout: 6_000 });
    await expect(paneB.getByTestId('composer-session-provider-badge')).toContainText('R381ProviderBeta');
    await expect(paneA.getByTestId('composer-session-provider-badge')).toHaveCount(0);
    await expect(modelBtnA).toContainText('alpha-m1');

    const settingsAfter = fs.readFileSync(srv.settingsPath);
    expect(Buffer.compare(settingsAfter, settingsBefore), '单会话切换服务商不得修改全局 settings.json').toBe(0);
  });

  test('T03 [新行为] 独立绑定会话发送请求体携带 beta-m2，切回「跟随全局」后列表恢复 Alpha 且徽标消失', async ({ page }) => {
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

    await expect(paneB.getByTestId('composer-session-provider-badge')).toContainText('R381ProviderBeta', { timeout: 8_000 });
    const modelBtnB = paneB.locator('[data-cgui="model-selector"] button').first();
    await modelBtnB.click();
    await page.getByTestId('model-picker-row').click();
    await page.getByTestId('model-submenu').getByRole('button', { name: /beta-m2/ }).click();
    await page.keyboard.press('Escape');

    const inputB = paneB.locator('[data-cgui="composer-input"]').first();
    await inputB.fill('验证三行菜单独立模型发送');
    await inputB.press('Enter');

    await expect.poll(() => chatPosts.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(1);
    expect(chatPosts.at(-1).sessionId).toBe(sessB.sid);
    expect(chatPosts.at(-1).model).toBe('beta-m2');

    // 切回「跟随全局」
    await modelBtnB.click();
    await page.getByTestId('model-provider-row').click();
    const provSub = page.getByTestId('provider-submenu');
    await provSub.getByRole('menuitemradio', { name: /跟随全局/ })
      .or(provSub.getByRole('option', { name: /跟随全局/ }))
      .first()
      .click();
    const modelSub = page.getByTestId('model-submenu');
    await expect(modelSub).toBeVisible({ timeout: 8_000 });
    await expect(modelSub.getByRole('button', { name: /alpha-m1/ })).toBeVisible();
    await expect(modelSub.getByRole('button', { name: /beta-m2/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(paneB.getByTestId('composer-session-provider-badge')).toHaveCount(0);
  });

  test('T04 [相邻回归] 存储损坏仍自动触发顶部告警条（无需顶栏独立按钮存在）', async ({ page }) => {
    const storePath = `${srv.configDir}/session-providers.json`;
    fs.writeFileSync(storePath, '{BROKEN_STORE_R381!!!', 'utf8');

    try {
      await bootApp(page, srv.base);
      await openSingleSession(page, sessA.title);
      const alert = page.locator('[role="alert"], [data-testid*="provider-store-corrupt"]').filter({ hasText: /损坏|重置/ }).first();
      await expect(alert, '移除顶栏服务商按钮后仍须自动水合并提示存储损坏').toBeVisible({ timeout: 10_000 });
    } finally {
      try { fs.rmSync(storePath, { force: true }); } catch { /* 忽略 */ }
    }
  });

  test('T05 [相邻回归] 非本机受限态禁用「服务商」行且零越权请求', async ({ page }) => {
    await page.route('**/api/auth-status*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ isLocal: false, viaTunnel: true, required: false, authed: true, accessProfile: 'readonly-approve' }),
    }));
    const providerCalls = [];
    page.on('request', (req) => {
      if (/\/api\/sessions\/[^/]+\/provider/.test(req.url())) providerCalls.push(`${req.method()} ${req.url()}`);
    });

    await bootApp(page, srv.base);
    await openSingleSession(page, sessA.title);

    const modelBtn = page.locator('[data-cgui="model-selector"] button').first();
    await modelBtn.click();
    const provRow = page.getByTestId('model-provider-row');
    await expect(provRow).toBeVisible();
    const disabled = await provRow.evaluate((el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true');
    expect(disabled, '非本机受限态必须禁用「服务商」行').toBe(true);
    expect(providerCalls, '非本机受限态不得发出 /api/sessions/:sid/provider 请求').toEqual([]);
  });
});
