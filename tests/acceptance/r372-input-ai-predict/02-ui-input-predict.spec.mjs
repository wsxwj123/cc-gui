// r372-input-ai-predict Playwright 双引擎 UI 黑盒验收测试（共 7 条：T12–T18）
// 零内部模块导入、零内部层 mock、零恒真断言、零 try/catch 吞错。
import {
  WIN_SDK_FAKE_CLI_SKIP,
  startIsolatedServer,
  startMockUpstream,
  startTunnelEdgeProxy,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  composerInputOf,
  ensureFrontendBuilt,
  expect,
  openInputPredictSettingsSection,
  openSessionByTitle,
  registerTeardown,
  selectSplitCount,
  suggestionPillOf,
  test,
  urlMatchesPath,
} from './helpers/ui-helpers.mjs';
import {
  findUiSelectByOption,
  readUiSelectText,
  selectUiOption,
} from '../ui-select-helper.mjs';

/** 在「输入预测增强」配置区块内按可访问性角色定位开关、风格下拉与模型输入框 */
async function locateInputPredictControls(page, modal) {
  const heading = modal.getByText(/输入预测增强/).first();
  await expect(heading, '设置中心须展示「输入预测增强」标题').toBeVisible({ timeout: 10_000 });
  const container = heading.locator('xpath=ancestor::*[self::section or self::div][count(.//input|.//*[@role="switch"]|.//*[@role="combobox"]|.//select)>=2][1]');
  const scope = (await container.count()) > 0 ? container : modal;

  const enhancedSwitch = scope.locator('[role="switch"], input[type="checkbox"]').first();
  const toneSelect = await findUiSelectByOption(page, scope, (opt) => /活人自然|简洁克制|natural|concise/i.test(`${opt.value} ${opt.text} ${opt.label}`));
  const modelInput = scope.locator('input[type="text"], input:not([type="checkbox"]):not([type="radio"]):not([type="range"])').first();

  return { scope, enhancedSwitch, toneSelect, modelInput };
}

test('T12 [§1.1/§1.2/B01] 设置中心「输入预测增强」默认态、切换开关/风格/模型保存及刷新持久化', async ({ page }) => {
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t12' });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
  });

  await bootApp(page, srv.base);
  const modal = await openInputPredictSettingsSection(page);
  const { enhancedSwitch, toneSelect, modelInput } = await locateInputPredictControls(page, modal);

  await expect(enhancedSwitch, '增强开关须可见').toBeVisible();
  expect(toneSelect, '风格选择下拉须存在（兼容 <UiSelect> 或原生 <select>）').toBeTruthy();
  await expect(modelInput, '自定义模型输入框须可见').toBeVisible();

  // 默认态核验
  const isCheckedInit = await enhancedSwitch.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true);
  expect(isCheckedInit, 'enhanced 默认须为开启').toBe(true);
  expect(await readUiSelectText(toneSelect)).toMatch(/活人自然|natural/i);
  await expect(modelInput).toHaveValue('');

  // 切换增强开关 -> 监听真实 PUT /api/prefs/input-predict 返回 200
  const putSwitchPromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/input-predict')
  ), { timeout: 10_000 });
  await enhancedSwitch.click();
  const putSwitchRes = await putSwitchPromise;
  expect(putSwitchRes.status()).toBe(200);

  // 通过统一 UiSelect 辅助切换风格为「简洁克制」
  const putTonePromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/input-predict')
  ), { timeout: 10_000 });
  await selectUiOption(page, toneSelect, { label: /简洁克制|concise/i });
  const putToneRes = await putTonePromise;
  expect(putToneRes.status()).toBe(200);

  // 填写自定义模型并触发保存
  const putModelPromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/input-predict')
  ), { timeout: 10_000 });
  await modelInput.fill('claude-haiku-4-5');
  await modelInput.press('Enter');
  const putModelRes = await putModelPromise;
  expect(putModelRes.status()).toBe(200);

  // 刷新页面后持久化仍保留
  await page.reload({ waitUntil: 'domcontentloaded' });
  const modalAfter = await openInputPredictSettingsSection(page);
  const after = await locateInputPredictControls(page, modalAfter);
  const isCheckedAfter = await after.enhancedSwitch.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true);
  expect(isCheckedAfter, '刷新后 enhanced 关闭状态须保持').toBe(false);
  expect(await readUiSelectText(after.toneSelect)).toMatch(/简洁克制|concise/i);
  await expect(after.modelInput).toHaveValue('claude-haiku-4-5');
});

test('T13 [§2.1] 双窗口通过 WS input-predict-prefs 实时同步增强配置', async ({ browser }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t13' });
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  try {
    await bootApp(pageA, srv.base);
    await bootApp(pageB, srv.base);

    const modalA = await openInputPredictSettingsSection(pageA);
    const modalB = await openInputPredictSettingsSection(pageB);
    const ctrlsA = await locateInputPredictControls(pageA, modalA);
    const ctrlsB = await locateInputPredictControls(pageB, modalB);

    await expect(ctrlsB.toneSelect).toBeVisible();
    await selectUiOption(pageA, ctrlsA.toneSelect, { label: /简洁克制|concise/i });

    await expect.poll(async () => readUiSelectText(ctrlsB.toneSelect), {
      timeout: 8_000,
      message: '窗口 B 须通过 WS 实时同步风格为简洁克制',
    }).toMatch(/简洁克制|concise/i);

    await ctrlsA.enhancedSwitch.click();
    await expect.poll(
      async () => ctrlsB.enhancedSwitch.evaluate((el) => el.getAttribute('aria-checked') === 'true' || el.checked === true),
      { timeout: 8_000, message: '窗口 B 须通过 WS 实时同步增强开关为关闭' },
    ).toBe(false);
  } finally {
    await ctxA.close();
    await ctxB.close();
    await srv.stop();
  }
});

test('T14 [B16] 公网受限模式（standard / readonly-approve）Fail-Closed 禁用写操作且不暴露模型明细', async ({ page }) => {
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t14', enableFakeCloudflared: true });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
  });
  await srv.api('PUT', '/api/prefs/input-predict', { model: 'claude-haiku-4-5' });

  // 仅精准放行公网受限模式遍历设置页签产生的预期 403，及关闭 edge 边缘代理瞬间产生的断连报错（Chromium / WebKit 双引擎文案）
  allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 403/i);
  allowExpectedConsoleError(page, /net::ERR_CONNECTION_REFUSED/i);
  allowExpectedConsoleError(page, /Failed to load resource: Could not connect to the server\./i);
  allowExpectedConsoleError(page, /WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/ws' failed/i);

  for (const profile of ['standard', 'readonly-approve']) {
    const tun = await srv.startTunnelAndLogin(profile, `r372-ui-${profile}`, 'R372!UiSec#2026', '203.0.113.41');
    const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.41', cookie: tun.cookie });
    try {
      await bootApp(page, edge.base);
      const modal = await openInputPredictSettingsSection(page);
      const bodyText = await modal.innerText();
      expect(bodyText, `${profile} 不得泄露自定义模型名`).not.toContain('claude-haiku-4-5');
      expect(bodyText, `${profile} 不得泄露上游 baseURL`).not.toContain(upstream.baseURL);

      const { enhancedSwitch, toneSelect, modelInput } = await locateInputPredictControls(page, modal);
      if (await enhancedSwitch.isVisible().catch(() => false)) {
        const disabled = await enhancedSwitch.evaluate((el) => el.disabled || el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('fieldset[disabled]')));
        expect(disabled, `${profile} 增强开关须处于禁用态`).toBe(true);
      }
      if (toneSelect && await toneSelect.isVisible().catch(() => false)) {
        const disabled = await toneSelect.evaluate((el) => el.disabled || el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('fieldset[disabled]')));
        expect(disabled, `${profile} 风格下拉须处于禁用态`).toBe(true);
      }
      if (await modelInput.isVisible().catch(() => false)) {
        await expect(modelInput, `${profile} 模型输入框须为空`).toHaveValue('');
        const disabled = await modelInput.evaluate((el) => el.disabled || el.readOnly || Boolean(el.closest('fieldset[disabled]')));
        expect(disabled, `${profile} 模型输入框须处于禁用或只读态`).toBe(true);
      }
    } finally {
      await edge.close();
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  }
});

test('T15 [B16] 鉴权未解析态（挂起 /api/auth-status）Fail-Closed 禁用写操作且不暴露模型明细', async ({ page }) => {
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t15' });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
  });
  await srv.api('PUT', '/api/prefs/input-predict', { model: 'claude-haiku-4-5' });

  await page.route('**/api/auth-status*', () => { /* 保持挂起模拟鉴权未解析态 */ });
  await bootApp(page, srv.base);
  const modal = await openInputPredictSettingsSection(page);
  const text = await modal.innerText();
  expect(text, '鉴权未解析态不得泄露自定义模型明细').not.toContain('claude-haiku-4-5');

  const { enhancedSwitch, modelInput } = await locateInputPredictControls(page, modal);
  if (await enhancedSwitch.isVisible().catch(() => false)) {
    const disabled = await enhancedSwitch.evaluate((el) => el.disabled || el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('fieldset[disabled]')));
    expect(disabled, '鉴权未解析态增强开关须处于禁用态').toBe(true);
  }
  if (await modelInput.isVisible().catch(() => false)) {
    const disabled = await modelInput.evaluate((el) => el.disabled || el.readOnly || Boolean(el.closest('fieldset[disabled]')));
    expect(disabled, '鉴权未解析态模型输入框须处于禁用态').toBe(true);
  }
  await page.unroute('**/api/auth-status*');
});

test('T16 [B01/B10/§2.3] 增强建议胶囊展示（含适度 Emoji）、空框 Tab 接纳填入末尾不自动发送与 Esc 忽略关闭', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t16', initialPrefs: { promptSuggestions: true } });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-haiku-4-5'],
  });
  await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });

  const ws = srv.createWorkspace('t16-ws');
  const sess = srv.seedSession(ws, { title: 'T16增强建议Tab验收', turns: [{ q: '准备', a: 'T16_READY' }] });

  const SUG_TAB = '顺手跑下构建检查吧 😊';
  const SUG_ESC = '再看一下侧栏样式吧';
  let turn = 0;
  upstream.setHandler((req, res, _rec, { sendText }) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    turn += 1;
    sendText(turn === 1 ? SUG_TAB : SUG_ESC);
  });

  await bootApp(page, srv.base, { localStorageEntries: { 'cgui-prompt-suggestions': '1' } });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T16_READY' });

  let chatPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chat(?:\?|$)/.test(req.url())) chatPosts += 1;
  });

  const input = composerInputOf(page);
  await input.fill('第一轮对话触发活人建议');
  await input.press('Enter');

  const pill1 = suggestionPillOf(page, SUG_TAB);
  await expect(pill1, '回合结束后须呈现含 Emoji 的活人增强建议胶囊').toBeVisible({ timeout: 15_000 });

  await input.click();
  await expect(input).toHaveValue('');
  const beforeTabPosts = chatPosts;

  await page.keyboard.press('Tab');
  await expect(input, '空框单按 Tab 须将完整建议（含 Emoji）填入输入框').toHaveValue(SUG_TAB, { timeout: 5_000 });
  await expect(pill1, '接纳建议后胶囊须收起').toBeHidden({ timeout: 5_000 });

  const caret = await input.evaluate((el) => ({ start: el.selectionStart, end: el.selectionEnd, len: el.value.length }));
  expect(caret.start).toBe(caret.len);
  expect(caret.end).toBe(caret.len);
  await page.waitForTimeout(300);
  expect(chatPosts, '空框 Tab 接纳绝不得自动发送').toBe(beforeTabPosts);

  // Esc 忽略关闭（等待单会话 5 秒冷却窗口释放后再发起第 2 轮）
  await page.waitForTimeout(5300);
  await input.fill('');
  await input.fill('第二轮测试 Esc 关闭');
  await input.press('Enter');
  const pill2 = suggestionPillOf(page, SUG_ESC);
  await expect(pill2).toBeVisible({ timeout: 15_000 });

  await input.click();
  await page.keyboard.press('Escape');
  await expect(pill2, '按 Esc 须立即忽略关闭建议胶囊').toBeHidden({ timeout: 5_000 });
  await expect(input).toHaveValue('');
});

test('T17 [§2.3] 小胶囊既有点击操作兼容：点击发送、点击编辑填入不发送、点击关闭忽略', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t17', initialPrefs: { promptSuggestions: true } });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-haiku-4-5'],
  });
  await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'concise', model: '' });

  const ws = srv.createWorkspace('t17-ws');
  const sess = srv.seedSession(ws, { title: 'T17胶囊点击兼容', turns: [{ q: '准备', a: 'T17_READY' }] });

  const SUG_EDIT = '检查接口错误码';
  const SUG_SEND = '运行单元测试';
  const SUG_CLOSE = '查看构建日志';
  const replies = [SUG_EDIT, SUG_SEND, SUG_CLOSE];
  let idx = 0;
  upstream.setHandler((req, res, _rec, { sendText }) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    sendText(replies[idx] || SUG_CLOSE);
    idx += 1;
  });

  await bootApp(page, srv.base, { localStorageEntries: { 'cgui-prompt-suggestions': '1' } });
  await openSessionByTitle(page, sess.title, { workspaceName: ws.name, waitText: 'T17_READY' });

  let chatPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/chat(?:\?|$)/.test(req.url())) chatPosts += 1;
  });

  const input = composerInputOf(page);

  // ① 点击编辑填入输入框不自动发送
  await input.fill('第一轮点击编辑');
  await input.press('Enter');
  const pillEdit = suggestionPillOf(page, SUG_EDIT);
  await expect(pillEdit).toBeVisible({ timeout: 15_000 });
  const editWrap = page.locator('[data-cgui="composer"]').locator('..').filter({ hasText: SUG_EDIT }).first();
  const editBtn = editWrap.getByRole('button', { name: /编辑|填入/ }).first();
  const postsBeforeEdit = chatPosts;
  await editBtn.click();
  await expect(input).toHaveValue(SUG_EDIT, { timeout: 5_000 });
  expect(chatPosts, '点击编辑按钮不得自动发送').toBe(postsBeforeEdit);

  // ② 点击胶囊直接发送（等待单会话 5 秒冷却窗口释放）
  await page.waitForTimeout(5300);
  await input.fill('第二轮点击发送');
  await input.press('Enter');
  const pillSend = suggestionPillOf(page, SUG_SEND);
  await expect(pillSend).toBeVisible({ timeout: 15_000 });
  const postsBeforeSend = chatPosts;
  await pillSend.click();
  await expect.poll(() => chatPosts, { timeout: 10_000, message: '点击胶囊须直接发送' }).toBeGreaterThan(postsBeforeSend);

  // ③ 点击关闭忽略（等待单会话 5 秒冷却窗口释放）
  await page.waitForTimeout(5300);
  await input.fill('第三轮点击关闭');
  await input.press('Enter');
  const pillClose = suggestionPillOf(page, SUG_CLOSE);
  await expect(pillClose).toBeVisible({ timeout: 15_000 });
  const closeWrap = page.locator('[data-cgui="composer"]').locator('..').filter({ hasText: SUG_CLOSE }).first();
  const closeBtn = closeWrap.getByRole('button', { name: /关闭|忽略|取消/ }).first();
  await closeBtn.click();
  await expect(pillClose).toBeHidden({ timeout: 5_000 });
});

test('T18 [B09/§2.3] 多窗格会话隔离与非空草稿保护（迟到建议与 Tab 均不覆盖已有草稿）', async ({ page }) => {
  test.skip(Boolean(WIN_SDK_FAKE_CLI_SKIP), String(WIN_SDK_FAKE_CLI_SKIP || ''));
  ensureFrontendBuilt();
  const upstream = await startMockUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t18', initialPrefs: { promptSuggestions: true } });
  registerTeardown(page, async () => {
    await srv.stop();
    await upstream.close();
  });

  await srv.activateProvider({
    type: 'anthropic',
    baseURL: upstream.baseURL,
    models: ['claude-haiku-4-5'],
  });
  await srv.api('PUT', '/api/prefs/input-predict', { enhanced: true, tone: 'natural', model: '' });

  const ws = srv.createWorkspace('t18-ws');
  const sessA = srv.seedSession(ws, { title: 'T18窗格A会话', turns: [{ q: 'A', a: 'T18_A_READY' }] });
  const sessB = srv.seedSession(ws, { title: 'T18窗格B会话', turns: [{ q: 'B', a: 'T18_B_READY' }] });

  const SUG_A = '这是仅属于窗格A的增强建议';
  upstream.setHandler((req, res, _rec, { sendText, trackTimer }) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    trackTimer(setTimeout(() => sendText(SUG_A), 600));
  });

  await bootApp(page, srv.base, { localStorageEntries: { 'cgui-prompt-suggestions': '1' } });
  const panes = await selectSplitCount(page, 2);
  const paneA = panes.nth(0);
  const paneB = panes.nth(1);

  await paneA.click();
  await openSessionByTitle(page, sessA.title, { workspaceName: ws.name, waitText: 'T18_A_READY' });
  await paneB.click();
  await openSessionByTitle(page, sessB.title, { workspaceName: ws.name, waitText: 'T18_B_READY' });

  // 在窗格 A 发送消息，并在迟到建议返回前输入非空草稿
  const inputA = composerInputOf(paneA);
  await inputA.fill('触发迟到建议A');
  await inputA.press('Enter');
  const DRAFT = '我还未发出的草稿';
  await inputA.fill(DRAFT);

  // 等待建议到达：须仅出现在窗格 A、绝不出现在窗格 B，且绝不覆盖已有草稿
  const pillA = suggestionPillOf(paneA, SUG_A);
  await expect(pillA, '会话 A 的建议须呈现在窗格 A').toBeVisible({ timeout: 15_000 });
  await expect(paneB.getByText(SUG_A), '会话 A 的建议绝不得泄漏到窗格 B').toHaveCount(0);
  await expect(inputA, '迟到建议绝不得覆盖非空草稿').toHaveValue(DRAFT);

  // 非空草稿下按 Tab 不得替换草稿
  await inputA.click();
  await page.keyboard.press('Tab');
  await page.waitForTimeout(120);
  await expect(inputA, '非空草稿按 Tab 严禁替换为建议文本').toHaveValue(DRAFT);
});
