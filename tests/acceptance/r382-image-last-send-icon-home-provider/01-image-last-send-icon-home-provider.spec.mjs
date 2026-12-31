import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootApp, openSingleSession, pickHomeWorkspace } from './helpers/harness.mjs';

test.describe('r382 生图记忆上次服务商、窄窗发送纯图标与首页新建会话选服务商', () => {
  let srv;
  let ws;
  let sessA;
  let provAId;
  let provBId;

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r382' });
    ws = srv.createWorkspace('ws-r382-demo');
    sessA = srv.writeSession(ws, { title: 'R382 会话甲' });

    const rA = await srv.createCustomProvider({
      name: 'R382ProviderAlpha',
      type: 'anthropic',
      baseURL: 'https://alpha.r382.invalid',
      apiKey: 'sk-r382-alpha-key',
      models: ['alpha-m1', 'alpha-m2'],
      defaultModel: 'alpha-m1',
    });
    expect(rA.status).toBe(200);
    provAId = rA.json?.provider?.id || rA.json?.id;

    const rB = await srv.createCustomProvider({
      name: 'R382ProviderBeta',
      type: 'anthropic',
      baseURL: 'https://beta.r382.invalid',
      apiKey: 'sk-r382-beta-key',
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

  test('T01 [新行为] 生图面板自动记忆并选用上一轮生图（及历史最近任务）的 Provider', async ({ page }) => {
    const imgProviders = [
      { id: 'img-alpha', name: '图生Alpha', protocol: 'openai', baseURL: 'https://img-a.invalid', model: 'm-a', models: ['m-a'], savePath: ws.cwd, hasKey: true },
      { id: 'img-beta', name: '图生Beta', protocol: 'openai', baseURL: 'https://img-b.invalid', model: 'm-b', models: ['m-b'], savePath: ws.cwd, hasKey: true },
    ];
    let imgHistory = [];
    const generateCalls = [];

    await page.route('**/api/image-providers', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ providers: imgProviders }),
    }));
    await page.route('**/api/image/history', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ history: imgHistory }),
    }));
    await page.route('**/api/image/pricing*', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ credits: null, n: 1 }),
    }));
    await page.route('**/api/image/generate', async (route) => {
      const body = route.request().postDataJSON?.() || {};
      generateCalls.push(body);
      imgHistory = [{
        id: 'job-r382-1',
        providerId: body.providerId,
        prompt: body.prompt,
        status: 'done',
        createdAt: new Date().toISOString(),
        files: [],
      }];
      await route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ jobId: 'job-r382-1' }),
      });
    });

    await bootApp(page, srv.base);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'image', forceOpen: true } })));
    const sel = page.getByTestId('image-provider-select').first();
    await expect(sel).toBeVisible({ timeout: 10_000 });
    await expect(sel).toContainText('图生Alpha');

    // 选择 Beta 并发起一轮生图
    await sel.click();
    await page.getByRole('option', { name: /图生Beta/ }).first().click();
    await expect(sel).toContainText('图生Beta');
    const promptBox = page.locator('textarea').filter({ hasText: '' }).last();
    await promptBox.fill('一只晒太阳的橘猫');
    await page.getByRole('button', { name: /生成/ }).first().click();
    await expect.poll(() => generateCalls.length, { timeout: 6_000 }).toBe(1);
    expect(generateCalls[0].providerId).toBe('img-beta');

    // 刷新页面重开面板：应记住上一轮生图的 Beta
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-cgui="sidebar"]').first().waitFor({ state: 'visible', timeout: 15_000 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'image', forceOpen: true } })));
    await expect(page.getByTestId('image-provider-select').first()).toContainText('图生Beta', { timeout: 10_000 });

    // 清空 localStorage 后再次重开：应从历史记录最近一条任务的 providerId 回退选中 Beta
    await page.evaluate(() => localStorage.clear());
    await bootApp(page, srv.base);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'image', forceOpen: true } })));
    await expect(page.getByTestId('image-provider-select').first()).toContainText('图生Beta', { timeout: 10_000 });
  });

  test('T02 [新行为] 首页中窄态与会话窄窗格态发送按钮隐藏文字仅保留图标，不挤压裁切', async ({ page }) => {
    await bootApp(page, srv.base);
    await pickHomeWorkspace(page, ws.name);
    // 缩窄视口模拟图 1 中窄态首页输入框（~440–480px）
    await page.setViewportSize({ width: 520, height: 820 });
    await page.waitForTimeout(200);

    // 窄视口下首页输入框约 420–480px（模拟图 1 场景）
    const homeSend = page.getByTestId('home-send').first();
    await expect(homeSend).toBeVisible({ timeout: 8_000 });
    const homeComposerWidth = await page.locator('.cgui-home-composer').first().evaluate((el) => el.getBoundingClientRect().width);
    expect(homeComposerWidth, '测试夹具须让首页输入框落入 <560px 中窄区').toBeLessThan(560);

    const homeLabelVisible = await homeSend.locator('.cgui-action-label').evaluate((el) => getComputedStyle(el).display !== 'none');
    expect(homeLabelVisible, `首页输入框宽 ${Math.round(homeComposerWidth)}px (<560px) 时发送按钮不得显示文字`).toBe(false);
    const homeBox = await homeSend.boundingBox();
    expect(homeBox.width, '纯图标发送按钮不得被拉宽或挤压变形').toBeLessThanOrEqual(40);
    expect(homeBox.width, '纯图标发送按钮须保留可点击宽度').toBeGreaterThanOrEqual(28);
    const homeOverflow = await homeSend.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(homeOverflow, '首页发送按钮内容不得裁切溢出').toBeLessThanOrEqual(1);

    // 宽桌面视口下首页恢复显示「发送」文字
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    const wideLabelVisible = await homeSend.locator('.cgui-action-label').evaluate((el) => getComputedStyle(el).display !== 'none');
    expect(wideLabelVisible, '宽视口首页输入框 (>=560px) 发送按钮应恢复显示文字').toBe(true);

    // 会话页窄窗格（<=540px）同样仅保留图标按钮
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSingleSession(page, sessA.title);
    await page.setViewportSize({ width: 520, height: 820 });
    const chatSend = page.locator('[data-cgui="send-btn"]').first();
    await expect(chatSend).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(200);
    const chatLabelVisible = await chatSend.locator('.cgui-action-label').evaluate((el) => getComputedStyle(el).display !== 'none');
    expect(chatLabelVisible, '会话窄窗格 (<=540px) 发送按钮不得显示文字').toBe(false);
    const chatBox = await chatSend.boundingBox();
    expect(chatBox.width, '会话窄窗格纯图标发送按钮宽度须 <=40px').toBeLessThanOrEqual(40);
  });

  test('T03 [新行为] 首页新建会话可选独立 Provider，选完自动切入模型列表且发送前绑定草稿', async ({ page }) => {
    const settingsBefore = fs.readFileSync(srv.settingsPath);
    const events = [];
    await page.route('**/api/sessions/*/provider', async (route) => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON?.() || {};
        events.push({ kind: 'put-provider', url: route.request().url(), body });
        const draftId = route.request().url().split('/api/sessions/')[1].split('/provider')[0];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            mode: 'session',
            binding: { providerId: body.providerId, draftId },
            effective: { providerId: body.providerId, name: 'R382ProviderBeta', model: 'beta-m1', available: true },
          }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/chat', async (route) => {
      const body = route.request().postDataJSON?.() || {};
      events.push({ kind: 'chat', body });
      await route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, skippedByTest: true }),
      });
    });

    await bootApp(page, srv.base);
    await pickHomeWorkspace(page, ws.name);

    const modelBtn = page.locator('.cgui-home-composer [data-cgui="model-selector"] button').first();
    await expect(modelBtn).toContainText('alpha-m1', { timeout: 8_000 });
    await modelBtn.click();

    const provRow = page.getByTestId('model-provider-row');
    await expect(provRow).toBeVisible();
    await expect(provRow, '首页新建会话「服务商」行必须启用可选').toBeEnabled();
    await provRow.click();

    const provSub = page.getByTestId('provider-submenu');
    await expect(provSub).toBeVisible();
    await provSub.getByRole('menuitemradio', { name: /R382ProviderBeta/ }).first().click();

    const modelSub = page.getByTestId('model-submenu');
    await expect(modelSub).toBeVisible({ timeout: 8_000 });
    await expect(modelSub).toContainText('R382ProviderBeta');
    await expect(modelSub.getByRole('button', { name: /beta-m1/ })).toBeVisible();
    await expect(modelSub.getByRole('button', { name: /beta-m2/ })).toBeVisible();
    await expect(modelSub.getByRole('button', { name: /alpha-m2/ })).toHaveCount(0);

    await modelSub.getByRole('button', { name: /beta-m2/ }).click();
    await page.keyboard.press('Escape');
    await expect(modelBtn).toContainText('beta-m2', { timeout: 6_000 });
    await expect(page.locator('.cgui-home-composer').getByTestId('composer-session-provider-badge')).toContainText('R382ProviderBeta');

    const input = page.getByTestId('home-input').first();
    await input.fill('首页独立服务商首条消息');
    await page.getByTestId('home-send').first().click();

    await expect.poll(() => events.filter((e) => e.kind === 'chat').length, { timeout: 10_000 }).toBe(1);
    const putIdx = events.findIndex((e) => e.kind === 'put-provider');
    const chatIdx = events.findIndex((e) => e.kind === 'chat');
    expect(putIdx, '发送首条消息前须先调用 PUT /api/sessions/:draftId/provider').toBeGreaterThanOrEqual(0);
    expect(putIdx, 'PUT 草稿服务商绑定必须早于 POST /api/chat').toBeLessThan(chatIdx);
    expect(events[putIdx].body.providerId).toBe(provBId);
    expect(events[putIdx].body.draft).toBe(true);
    expect(events[chatIdx].body.model).toBe('beta-m2');

    const settingsAfter = fs.readFileSync(srv.settingsPath);
    expect(Buffer.compare(settingsAfter, settingsBefore), '首页选服务商不得改写全局 settings.json').toBe(0);
  });

  test('T04 [新行为] 首页草稿服务商绑定失败时中止首条发送并提示，不误用全局服务商发出', async ({ page }) => {
    let chatCalled = 0;
    await page.route('**/api/sessions/*/provider', async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({
          status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '模拟绑定失败' }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('**/api/chat', async (route) => {
      chatCalled += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });

    await bootApp(page, srv.base);
    await pickHomeWorkspace(page, ws.name);
    await page.locator('.cgui-home-composer [data-cgui="model-selector"] button').first().click();
    const provRowT04 = page.getByTestId('model-provider-row');
    await expect(provRowT04).toBeEnabled({ timeout: 5_000 });
    await provRowT04.click();
    await page.getByTestId('provider-submenu').getByRole('menuitemradio', { name: /R382ProviderBeta/ }).first().click();
    await expect(page.getByTestId('model-submenu')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    await page.getByTestId('home-input').first().fill('不应误发到全局');
    await page.getByTestId('home-send').first().click();

    await expect(page.getByText(/模拟绑定失败|绑定.*失败/)).toBeVisible({ timeout: 6_000 });
    await page.waitForTimeout(300);
    expect(chatCalled, '绑定草稿服务商失败时严禁发出 POST /api/chat').toBe(0);
  });

  test('T05 [相邻回归] 非本机受限态首页禁用服务商行；生图记忆 ID 已删除时回退首项', async ({ page }) => {
    const imgProviders = [
      { id: 'img-alpha', name: '图生Alpha', protocol: 'openai', baseURL: 'https://img-a.invalid', model: 'm-a', models: ['m-a'], savePath: ws.cwd, hasKey: true },
      { id: 'img-gamma', name: '图生Gamma', protocol: 'openai', baseURL: 'https://img-g.invalid', model: 'm-g', models: ['m-g'], savePath: ws.cwd, hasKey: true },
    ];
    await page.route('**/api/image-providers', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ providers: imgProviders }),
    }));
    await page.route('**/api/image/history', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ history: [{ id: 'old-1', providerId: 'img-deleted', status: 'done' }] }),
    }));
    await page.route('**/api/image/pricing*', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ credits: null, n: 1 }),
    }));
    await page.route('**/api/auth-status*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ isLocal: false, viaTunnel: true, required: false, authed: true, accessProfile: 'readonly-approve' }),
    }));
    const providerCalls = [];
    page.on('request', (req) => {
      if (/\/api\/sessions\/[^/]+\/provider/.test(req.url())) providerCalls.push(req.url());
    });

    await bootApp(page, srv.base, { 'cgui-image-last-provider-id': 'img-deleted' });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('cgui:open-panel', { detail: { id: 'image', forceOpen: true } })));
    await expect(page.getByTestId('image-provider-select').first()).toContainText('图生Alpha', { timeout: 10_000 });

    await page.locator('.cgui-home-composer [data-cgui="model-selector"] button').first().click();
    const provRow = page.getByTestId('model-provider-row');
    await expect(provRow).toBeVisible();
    await expect(provRow).toBeDisabled();
    expect(providerCalls).toEqual([]);
  });
});
