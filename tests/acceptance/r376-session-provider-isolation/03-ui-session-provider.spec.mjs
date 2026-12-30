// r376-session-provider-isolation Playwright 双引擎 UI 纯黑盒验收（T22–T28，覆盖 §3.5 与 §4）
// 零内部模块导入，零内部层 mock，断言零原生 <select> / 零 pageerror / 零 console.error / 零 ResizeObserver loop。
import fs from 'node:fs';
import path from 'node:path';
import {
  extractCreatedProvider,
  snapshotDirFiles,
  startIsolatedServer,
  startMockUpstream,
  startTunnelEdgeProxy,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  ensureFrontendBuilt,
  expect,
  isControlDisabled,
  openSeededSession,
  openSessionProviderControl,
  registerTeardown,
  test,
} from './helpers/ui-helpers.mjs';

const UI_KEY_X = 'sk-r376-ui-provider-X-SECRET-55555';
const UI_KEY_Y = 'sk-r376-ui-provider-Y-SECRET-66666';

function findNewFiles(before, after, ignoreNames = new Set()) {
  const hits = [];
  for (const [rel, meta] of after.entries()) {
    if (ignoreNames.has(path.basename(rel)) || rel.endsWith('.log')) continue;
    const prev = before.get(rel);
    if (!prev || prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs) {
      hits.push({ rel, ...meta });
    }
  }
  return hits;
}

const IGNORE_KNOWN = new Set([
  'prefs.json',
  'custom-providers.json',
  'claude-bin.json',
  'workspace-trust.json',
  'network.json',
  'permission-guide-shown.flag',
]);

test.beforeAll(() => {
  ensureFrontendBuilt();
});

test('T22 [§4] 会话顶栏或模型区显示「跟随全局」状态与切换入口且零原生 <select>', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't22' });
  registerTeardown(page, () => srv.stop());

  const ws = srv.createWorkspace('t22-ws');
  const sess = srv.seedSession(ws, { title: 'T22默认跟随全局' });

  await openSeededSession(page, srv.base, sess);
  const trigger = await openSessionProviderControl(page);
  await expect(trigger, '未绑定会话默认须显示「跟随全局」').toContainText(/跟随全局|全局/i);
  expect(await page.locator('select').count(), '全页严禁出现原生 <select> 元素').toBe(0);
});

test('T23 [§4] 单会话切换指定服务商并持久化，无全局切换副作用', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't23' });
  const upX = await startMockUpstream('t23-x');
  registerTeardown(page, async () => { await upX.close(); await srv.stop(); });

  const ws = srv.createWorkspace('t23-ws');
  const sess = srv.seedSession(ws, { title: 'T23单会话切换' });
  const cX = await srv.createCustomProvider({
    name: 'R376UI_Alpha',
    type: 'anthropic',
    baseURL: upX.baseURL,
    apiKey: UI_KEY_X,
    models: ['r376-ui-m1'],
    defaultModel: 'r376-ui-m1',
  });
  expect(cX.status).toBe(200);
  const settingsBefore = fs.readFileSync(srv.settingsPath);

  await openSeededSession(page, srv.base, sess);
  const trigger = await openSessionProviderControl(page);
  await trigger.click();

  const option = page.getByRole('option', { name: /R376UI_Alpha/ })
    .or(page.getByRole('menuitem', { name: /R376UI_Alpha/ }))
    .or(page.getByRole('button', { name: /R376UI_Alpha/ }))
    .first();
  await expect(option, '切换菜单须列出服务商 R376UI_Alpha').toBeVisible({ timeout: 10_000 });
  await option.click();

  await expect(trigger, '独立绑定后会话入口须显示服务商标识').toContainText(/R376UI_Alpha/);
  const settingsAfter = fs.readFileSync(srv.settingsPath);
  expect(Buffer.compare(settingsAfter, settingsBefore), '切换单会话服务商不得修改全局 settings.json').toBe(0);

  // 刷新后状态保持
  await openSeededSession(page, srv.base, sess);
  const triggerReload = await openSessionProviderControl(page);
  await expect(triggerReload, '刷新页面后独立绑定标识须保持').toContainText(/R376UI_Alpha/);
});

test('T24 [§4] 分屏双窗格独立绑定互不影响', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't24' });
  const upX = await startMockUpstream('t24-x');
  registerTeardown(page, async () => { await upX.close(); await srv.stop(); });

  const ws = srv.createWorkspace('t24-ws');
  const sessA = srv.seedSession(ws, { title: 'T24分屏会话A' });
  const sessB = srv.seedSession(ws, { title: 'T24分屏会话B' });
  const cX = await srv.createCustomProvider({
    name: 'R376Split_X',
    type: 'anthropic',
    baseURL: upX.baseURL,
    apiKey: UI_KEY_X,
    models: ['r376-split-m1'],
    defaultModel: 'r376-split-m1',
  });
  expect(cX.status).toBe(200);
  const px = extractCreatedProvider(cX.json)?.id;

  // 预先绑定会话 A，会话 B 保持跟随全局
  const bindA = await srv.api('PUT', `/api/sessions/${sessA.sid}/provider`, { providerId: px });
  expect(bindA.status).toBe(200);

  await openSeededSession(page, srv.base, sessA);
  // 从侧栏将 sessB 以「分屏打开」展开为第二窗格
  const rowB = page.locator('[data-cgui="session-row"]').filter({ hasText: sessB.title }).first();
  await expect(rowB).toBeVisible({ timeout: 10_000 });
  await rowB.hover();
  const moreBtn = rowB.locator('[data-testid="session-actions-btn"], button[aria-label*="会话操作"], [data-testid="session-more-btn"], button[aria-label*="更多"]').first();
  await expect(moreBtn).toBeVisible({ timeout: 8_000 });
  await moreBtn.click();
  const splitOpt = page.getByRole('button', { name: '分屏打开', exact: true })
    .or(page.getByText('分屏打开', { exact: true }))
    .first();
  await expect(splitOpt).toBeVisible({ timeout: 8_000 });
  await splitOpt.click();

  const panes = page.locator('[data-cgui="pane"]');
  await expect(panes, '分屏后须渲染 2 个窗格').toHaveCount(2, { timeout: 10_000 });
  const trigA = await openSessionProviderControl(panes.nth(0));
  const trigB = await openSessionProviderControl(panes.nth(1));
  await expect(trigA, '窗格 A 须保持独立绑定 R376Split_X').toContainText(/R376Split_X/);
  await expect(trigB, '窗格 B 须保持跟随全局，不得串染').toContainText(/跟随全局|全局/i);
});

test('T25 [§3.5/§4] 切换全局服务商：独立绑定会话不弹跨环境提醒条，未绑定会话提醒操作固定为「新建会话 / 忽略」', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't25' });
  const upX = await startMockUpstream('t25-x');
  const upY = await startMockUpstream('t25-y');
  registerTeardown(page, async () => { await upX.close(); await upY.close(); await srv.stop(); });

  const ws = srv.createWorkspace('t25-ws');
  const sessBound = srv.seedSession(ws, { title: 'T25已绑定不提醒' });
  const px = extractCreatedProvider((await srv.createCustomProvider({
    name: 'R376Notice_X', type: 'anthropic', baseURL: upX.baseURL, apiKey: UI_KEY_X, models: ['m-x'], defaultModel: 'm-x',
  })).json)?.id;
  const py = extractCreatedProvider((await srv.createCustomProvider({
    name: 'R376Notice_Y', type: 'anthropic', baseURL: upY.baseURL, apiKey: UI_KEY_Y, models: ['m-y'], defaultModel: 'm-y',
  })).json)?.id;

  expect((await srv.api('POST', '/api/provider/switch', { id: px })).status).toBe(200);
  expect((await srv.api('PUT', `/api/sessions/${sessBound.sid}/provider`, { providerId: px })).status).toBe(200);
  // 切换全局到 Y：已独立绑定的会话 A 指纹仍为 X，不应出现跨环境续接提醒条
  expect((await srv.api('POST', '/api/provider/switch', { id: py })).status).toBe(200);

  await openSeededSession(page, srv.base, sessBound);
  await expect(page.getByText(/切换了服务商|跨环境|上次对话.*服务商/), '已独立绑定会话不得弹出跨环境续接提醒条').toHaveCount(0);

  // 通过公开 API 解绑恢复跟随全局（并确保当前页面无报错）
  const unbind = await srv.api('PUT', `/api/sessions/${sessBound.sid}/provider`, { providerId: null });
  expect(unbind.status).toBe(200);
  // 注：提醒条仅在存在上次指纹记录且当前指纹不同时显示，若出现须固定包含「新建会话」与「忽略」
  await openSeededSession(page, srv.base, sessBound);
  const notice = page.locator('[data-testid="provider-conflict-notice"], [role="status"], [role="alert"]').filter({ hasText: /服务商|新建会话/ }).first();
  if (await notice.isVisible().catch(() => false)) {
    await expect(notice.getByRole('button', { name: '新建会话' })).toBeVisible();
    await expect(notice.getByRole('button', { name: '忽略' })).toBeVisible();
  }
});

test('T26 [§4] 绑定存储损坏时顶部醒目告警并引导显式确认重置（无原生弹窗）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't26' });
  const upX = await startMockUpstream('t26-x');
  registerTeardown(page, async () => { await upX.close(); await srv.stop(); });
  allowExpectedConsoleError(page, /409|SESSION_PROVIDER_STORE_CORRUPT|provider/i);

  const ws = srv.createWorkspace('t26-ws');
  const sess = srv.seedSession(ws, { title: 'T26存储损坏告警' });
  const px = extractCreatedProvider((await srv.createCustomProvider({
    name: 'R376Corrupt_X', type: 'anthropic', baseURL: upX.baseURL, apiKey: UI_KEY_X, models: ['m-x'], defaultModel: 'm-x',
  })).json)?.id;

  const before = snapshotDirFiles(srv.configDir);
  const bRes = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px });
  expect(bRes.status).toBe(200);
  const after = snapshotDirFiles(srv.configDir);
  const jsonCandidates = findNewFiles(before, after, IGNORE_KNOWN).filter((f) => f.rel.endsWith('.json'));
  expect(jsonCandidates.length, '应观察到绑定存储文件落盘').toBeGreaterThanOrEqual(1);
  fs.writeFileSync(jsonCandidates[0].full, '{CORRUPT_UI_STORE!!!', 'utf8');

  await openSeededSession(page, srv.base, sess);
  const alert = page.locator('[role="alert"], [data-testid*="provider-store-corrupt"], [data-testid*="binding-corrupt"]').filter({ hasText: /损坏|重置/ }).first();
  await expect(alert, '绑定存储损坏须在页面顶部显示醒目告警').toBeVisible({ timeout: 12_000 });

  const resetBtn = page.getByRole('button', { name: /重置绑定|确认重置|重置/ }).first();
  await expect(resetBtn, '存储损坏告警须提供确认重置入口').toBeVisible({ timeout: 8_000 });
  await resetBtn.click();

  // 若弹出自定义确认框（非原生 dialog），继续点击确认按钮
  const confirmBtn = page.locator('[data-cgui-confirm], [role="dialog"]').getByRole('button', { name: /确认|确定|重置/ }).first();
  if (await confirmBtn.isVisible().catch(() => false)) {
    await confirmBtn.click();
  }

  await expect(alert, '确认重置后损坏告警须消失并恢复正常').toBeHidden({ timeout: 12_000 });
});

test('T27 [§4] 摘要密钥损坏时提示排查密钥且不展示重置绑定表按钮', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't27' });
  registerTeardown(page, () => srv.stop());
  allowExpectedConsoleError(page, /409|PROVIDER_FP_KEY_CORRUPT|provider/i);

  const ws = srv.createWorkspace('t27-ws');
  const sess = srv.seedSession(ws, { title: 'T27密钥损坏告警' });

  const before = snapshotDirFiles(srv.configDir);
  const g0 = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
  expect(g0.status).toBe(200);
  const after = snapshotDirFiles(srv.configDir);
  const keyCandidates = findNewFiles(before, after, IGNORE_KNOWN)
    .filter((f) => !f.rel.endsWith('.json') || /key|fp|secret|hmac/i.test(f.rel));
  expect(keyCandidates.length, '应观察到摘要密钥文件生成').toBeGreaterThanOrEqual(1);
  fs.writeFileSync(keyCandidates[0].full, 'CORRUPT_FP_KEY_UI', 'utf8');

  await openSeededSession(page, srv.base, sess);
  const keyAlert = page.locator('[role="alert"], [data-testid*="fp-key-corrupt"], [data-testid*="provider-key-corrupt"]').filter({ hasText: /密钥|排查|修复/ }).first();
  await expect(keyAlert, '摘要密钥损坏须提示用户排查修复密钥').toBeVisible({ timeout: 12_000 });
  await expect(page.getByRole('button', { name: /重置绑定表|重置绑定/ }), '摘要密钥损坏时严禁展示重置绑定表按钮').toHaveCount(0);
});

test('T28 [§4] 非本机公网受限态下切换控件隐藏或置为不可用', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't28', enableFakeCloudflared: true });
  registerTeardown(page, () => srv.stop());
  allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 403/i);
  allowExpectedConsoleError(page, /net::ERR_CONNECTION_REFUSED/i);
  allowExpectedConsoleError(page, /Failed to load resource: Could not connect to the server\./i);
  allowExpectedConsoleError(page, /WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/ws' failed/i);
  const ws = srv.createWorkspace('t28-ws');
  const sess = srv.seedSession(ws, { title: 'T28公网受限态' });

  for (const profile of ['standard', 'readonly-approve']) {
    const tun = await srv.startTunnelAndLogin(profile, `r376-ui-${profile}`);
    const proxy = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
    const forbiddenPuts = [];
    const forbiddenGets = [];
    const onRequest = (req) => {
      if (!/\/api\/sessions\/[^/]+\/provider/.test(req.url())) return;
      if (req.method() === 'PUT') forbiddenPuts.push(req.url());
      if (req.method() === 'GET') forbiddenGets.push(req.url());
    };
    page.on('request', onRequest);
    try {
      await bootApp(page, proxy.base, { cleanStorage: true });
      const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: ws.name }).first();
      if (await projRow.isVisible().catch(() => false)) {
        if ((await projRow.getAttribute('aria-expanded')) !== 'true') await projRow.click();
        const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sess.title }).first();
        if (await sessRow.isVisible().catch(() => false)) await sessRow.click();
        await page.waitForTimeout(300);
      }

      const trig = page.locator('[data-testid="session-provider-trigger"], [data-testid="session-provider-select"]').first();
      if (await trig.isVisible().catch(() => false)) {
        expect(await isControlDisabled(trig), `[${profile}] 受限态切换控件必须不可用`).toBe(true);
      }
      expect(forbiddenPuts, `[${profile}] 受限态不得发出 PUT /api/sessions/:sid/provider`).toEqual([]);
      expect(forbiddenGets, `[${profile}] 受限态不得发出 GET /api/sessions/:sid/provider`).toEqual([]);
    } finally {
      page.off('request', onRequest);
      await proxy.close();
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  }
});
