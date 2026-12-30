// r352-ui-polish-and-settings-ux 纯黑盒 UI 验收（三）：T12–T15（覆盖 B15–B22, B26–B31, B48）
// 1) 设置中心 6 组 17 项「扩展」三合一 + 旧路由兼容 + 电脑操控独立归口（MCP 零残留、本机完备、公网只读拦截）
// 2) Provider 双栏锁高独立滚动、左置顶「+ 添加 Provider」、点行不误切全局生效、显式「设为当前使用」激活
// 3) Provider 未保存表单全路径二键确认框与放弃复位、新建态顶栏隐藏、密钥留空保留、删项回落与公网只读
// 4) 设置精简排版与关于页 4 条 GitHub 外链、全站零旧品牌/零 Emoji、5 大板块使用指引（展开/收起、键盘/IME/Esc）
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
} from './helpers/harness.mjs';
import {
  test,
  expect,
  MOD_KEY,
  OLD_BRAND_RE,
  EMOJI_RE,
  ALL_17_SETTINGS_LABELS,
  allowExpectedConsoleError,
  urlMatchesPath,
  bootApp,
  openSessionByTitle,
  openSettingsModal,
  openSettingsCategory,
  closeSettingsModal,
  measureBox,
  dispatchImeKey,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;
let mainSess;
let provAId;
let provBId;

const SECRET_A = 'sk-r352-prov-a-secret-KEEP9988';
const SECRET_B = 'sk-r352-prov-b-secret-KEEP7766';

test.beforeAll(async () => {
  srv = await startIsolatedServer({
    tag: 'r352-ui-settings',
    enableFakeCloudflared: true,
    initialSettings: { model: 'claude-sonnet-4-6', env: {} },
    initialMcpServers: {
      'r352-ui-mcp': { command: 'echo', args: ['hi'] },
    },
  });
  ws = srv.createWorkspace('r352-set-ws', { initGit: true, inHome: true });
  mainSess = srv.seedSession(ws, {
    title: 'T12设置扩展与Provider主会话',
    turns: [{ q: '基线提问', a: 'R352_SETTINGS_MAIN_READY' }],
  });

  // 预置两个自定义 Provider 并将 A 设为当前使用
  const rA = await srv.api('POST', '/api/custom-providers', {
    name: 'R352-Prov-Alpha',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6737/v1',
    apiKey: SECRET_A,
    models: ['alpha-m1', 'alpha-m2'],
  });
  provAId = rA.json?.provider?.id || rA.json?.id;

  const rB = await srv.api('POST', '/api/custom-providers', {
    name: 'R352-Prov-Beta',
    type: 'anthropic',
    baseURL: 'http://127.0.0.1:6738',
    apiKey: SECRET_B,
    models: ['beta-m1', 'beta-m2', 'beta-m3'],
  });
  provBId = rB.json?.provider?.id || rB.json?.id;

  if (provAId) {
    await srv.api('POST', '/api/provider/switch', { id: provAId });
  }
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

/** 提取设置弹窗右侧内容区可见文本（排除左侧 17 项分类导航栏，避免误扫导航分类名）。 */
async function getSettingsContentText(panel) {
  return panel.evaluate((root) => {
    const clone = root.cloneNode(true);
    const tabs = [...clone.querySelectorAll('[data-testid^="settings-tab-"]')];
    if (tabs.length >= 2) {
      let navRoot = tabs[0].parentElement;
      while (navRoot && navRoot !== clone && !tabs.every((t) => navRoot.contains(t))) {
        navRoot = navRoot.parentElement;
      }
      if (navRoot && navRoot !== clone) {
        navRoot.remove();
      } else {
        tabs.forEach((t) => t.remove());
      }
    } else {
      tabs.forEach((t) => t.remove());
    }
    return clone.innerText || clone.textContent || '';
  });
}

/** 精准定位 Provider 页左侧列表中的真实条目按钮/行元素（不匹配外层大 div 容器）。 */
function providerListItem(panel, name) {
  const interactive = panel
    .locator('button, [role="option"], [role="button"], [role="listitem"], li')
    .filter({ hasText: name })
    .filter({ hasNotText: /添加\s*Provider/i })
    .first();
  return interactive.or(panel.getByText(name, { exact: true }).first()).first();
}

/** 使用合法 Playwright API 按实时 inputValue() 定位设置表单内指定值的可见输入框。 */
async function findInputWithValue(panel, expectedValue, { timeout = 8_000, message } = {}) {
  const inputs = panel.locator('input:not([data-testid="settings-search"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
  let matchedIdx = -1;
  await expect.poll(async () => {
    const count = await inputs.count();
    for (let i = 0; i < count; i += 1) {
      const el = inputs.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const val = await el.inputValue().catch(() => null);
      if (val === expectedValue) {
        matchedIdx = i;
        return true;
      }
    }
    matchedIdx = -1;
    return false;
  }, { timeout, message: message || `表单中须存在值为「${expectedValue}」的可见输入框` }).toBe(true);
  return inputs.nth(matchedIdx);
}

test('T12 [B15 / B16 / B17 / B18] 设置 6 组 17 项「扩展」三合一与旧路由兼容、电脑操控独立归口且 MCP 零残留及公网只读拦截', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R352_SETTINGS_MAIN_READY' });

  const panel = await openSettingsModal(page);

  // 1) 左侧导航精确 18 项（r362 新增独立「浏览器」），不存在独立的旧「MCP」与「插件与技能」两项
  const navTabs = panel.locator('[data-testid^="settings-tab-"]');
  await expect(navTabs, '设置中心左侧分类总数须为 6 组 18 项').toHaveCount(18, { timeout: 8_000 });
  const navTexts = (await navTabs.allInnerTexts()).map((t) => t.trim());
  expect(navTexts, '设置导航严禁再保留独立的「插件与技能」项').not.toContain('插件与技能');
  expect(navTexts, '设置导航严禁再保留独立的「MCP」顶层项').not.toContain('MCP');
  for (const label of ALL_17_SETTINGS_LABELS) {
    expect(navTexts, `设置导航须包含「${label}」`).toContain(label);
  }

  // 2) 进入「扩展」：顶部展示「MCP」「技能」「插件」三页签；MCP 页签内零电脑操控残留
  await openSettingsCategory(panel, '扩展');
  for (const subTab of ['MCP', '技能', '插件']) {
    const tab = panel.getByRole('tab', { name: subTab, exact: true }).first()
      .or(panel.getByRole('button', { name: subTab, exact: true }).first());
    await expect(tab, `「扩展」顶部须展示页签「${subTab}」`).toBeVisible({ timeout: 6_000 });
    await tab.click();
    await page.waitForTimeout(80);
  }
  const mcpTab = panel.getByRole('tab', { name: 'MCP', exact: true }).first()
    .or(panel.getByRole('button', { name: 'MCP', exact: true }).first());
  await mcpTab.click();
  await page.waitForTimeout(100);
  const mcpPaneText = await getSettingsContentText(panel);
  expect(mcpPaneText.trim().length, '右侧「扩展 → MCP」内容区不得为空').toBeGreaterThan(0);
  expect(mcpPaneText, '扩展 → MCP 页签内严禁残留电脑操控卡片或授权开关').not.toMatch(/电脑操控|cua-driver|允许前台操控|屏幕录制/);

  // 3) 全局搜索与旧快捷键向后兼容直达「扩展」对应子页签
  const search = panel.getByTestId('settings-search').first();
  for (const [kw, expectedSub] of [['MCP', 'MCP'], ['技能', '技能'], ['插件', '插件'], ['市场', '插件']]) {
    await search.fill(kw);
    await page.waitForTimeout(120);
    const hit = panel.locator('[data-testid^="settings-tab-"], button').filter({ hasText: new RegExp(`${kw}|扩展`) }).first();
    await expect(hit, `设置搜索「${kw}」须命中跳转项`).toBeVisible({ timeout: 6_000 });
    await hit.click();
    await page.waitForTimeout(100);
    await expect(panel.getByText(expectedSub, { exact: false }).first(), `搜索「${kw}」后须停在扩展 → ${expectedSub}`).toBeVisible();
  }
  await search.fill('');

  // 4) 本机打开「电脑操控」独立选项卡：驱动安装/卸载、自检、权限引导、第三方开关、会话授权完备且零旧品牌名
  await openSettingsCategory(panel, '电脑操控');
  await page.waitForTimeout(150);
  const cuText = await getSettingsContentText(panel);
  expect(cuText, '设置「电脑操控」须完整整合驱动/权限/第三方开关/授权管理').toMatch(/电脑操控|驱动|权限|第三方|授权|安装|启用/);
  expect(cuText, '设置「电脑操控」可见文本不得含旧品牌名').not.toMatch(OLD_BRAND_RE);

  // 验证旧快捷键 ⌘8 / ⌘9 仍直达「扩展」对应页签
  await closeSettingsModal(page);
  for (const combo of [`${MOD_KEY}+8`, `${MOD_KEY}+9`]) {
    await page.keyboard.press(combo);
    const m = page.getByTestId('settings-modal-panel').first();
    await expect(m, `旧快捷键 ${combo} 须打开居中设置中心`).toBeVisible({ timeout: 8_000 });
    await expect(m.getByRole('tab', { name: 'MCP', exact: true }).first().or(m.getByRole('button', { name: 'MCP', exact: true }).first()), `旧快捷键 ${combo} 须直达「扩展」分类`).toBeVisible({ timeout: 6_000 });
    await closeSettingsModal(page);
  }

  // 5) 公网受限模式下打开「电脑操控」与「扩展」三页签：明确提示仅限电脑本机操作且写操作禁用
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
  const tun = await srv.startTunnelAndLogin('standard', 'r352-t12-remote', 'R352!T12Remote#2026', '203.0.113.62');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    const rPanel = await openSettingsModal(page, '电脑操控');
    await expect(rPanel, '公网受限态「电脑操控」须明确展示仅限本机操作提示').toContainText(/仅限.*本机|本机操作|远程.*受限|只读/, { timeout: 8_000 });
    const installBtn = rPanel.getByRole('button', { name: /^安装$|^卸载$|^重新检测$/ }).first();
    if (await installBtn.count() > 0 && await installBtn.isVisible().catch(() => false)) {
      expect(await installBtn.isDisabled(), '公网受限态电脑操控写/自检按钮必须禁用').toBe(true);
    }

    await openSettingsCategory(rPanel, '扩展');
    const addMcpBtn = rPanel.getByRole('button', { name: /添加|安装|测试连接|探测/ }).first();
    if (await addMcpBtn.count() > 0 && await addMcpBtn.isVisible().catch(() => false)) {
      expect(await addMcpBtn.isDisabled(), '公网受限态扩展页签写/探测操作必须禁用').toBe(true);
    }
    await closeSettingsModal(page);
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T13 [B19 / B20 / B21] Provider 双栏锁高独立滚动、左置顶添加、点行仅右侧查看编辑与显式「设为当前使用」才切换', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openSettingsModal(page, 'Provider');

  // 1) 「+ 添加 Provider」固定置顶在左侧列表顶部，紧贴其下是 Provider 列表项
  const addBtn = panel.getByRole('button', { name: /\+?\s*添加\s*Provider/i }).first();
  await expect(addBtn, '左栏顶部须固定置顶「+ 添加 Provider」按钮').toBeVisible({ timeout: 8_000 });
  const alphaRow = providerListItem(panel, 'R352-Prov-Alpha');
  const betaRow = providerListItem(panel, 'R352-Prov-Beta');
  await expect(alphaRow, '左侧列表须列出 R352-Prov-Alpha').toBeVisible({ timeout: 8_000 });
  await expect(betaRow, '左侧列表须列出 R352-Prov-Beta').toBeVisible({ timeout: 8_000 });

  const addBoxBefore = await measureBox(addBtn, '滚动前左栏置顶添加按钮');
  const alphaBoxBefore = await measureBox(alphaRow, '滚动前左栏 Alpha 行');
  expect(addBoxBefore.y, '「+ 添加 Provider」须位于 Provider 列表上方').toBeLessThan(alphaBoxBefore.y);

  // 2) 点击左侧 R352-Prov-Beta：仅右侧展示其编辑表单，不误切当前全局生效项（仍为 Alpha）
  let switchedCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/provider/switch')) switchedCount += 1;
  });

  await betaRow.click();
  await page.waitForTimeout(200);
  expect(switchedCount, '仅点击左侧 Provider 列表行严禁自动触发 /api/provider/switch 切换全局配置').toBe(0);

  // 右侧须展示 Beta 的名称编辑表单与顶部「设为当前使用」按钮
  const setActiveBtn = panel.getByRole('button', { name: /设为当前使用/ }).first();
  await expect(setActiveBtn, '查看非当前生效 Provider 时右侧顶部须显示「设为当前使用」按钮').toBeVisible({ timeout: 8_000 });
  const betaNameInput = await findInputWithValue(panel, 'R352-Prov-Beta', { timeout: 6_000, message: '右侧编辑表单须载入 R352-Prov-Beta 配置' });
  await expect(betaNameInput).toBeVisible();

  // 3) 右侧长表单大幅向下滚到底部时，左栏「+ 添加 Provider」按钮 top 坐标纹丝不动（独立滚动）
  const scrolledRight = await panel.evaluate((root) => {
    const candidates = [...root.querySelectorAll('div, section, form')].filter((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20 && r.left > root.getBoundingClientRect().left + 260;
    });
    const scroller = candidates.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
    if (!scroller) return { ok: false, moved: 0 };
    scroller.scrollTop = scroller.scrollHeight;
    return { ok: true, moved: scroller.scrollTop };
  });
  await page.waitForTimeout(120);
  const addBoxAfter = await measureBox(addBtn, '右侧滚底后左栏置顶添加按钮');
  expect(Math.abs(addBoxAfter.y - addBoxBefore.y), `右侧表单滚动时左栏「+ 添加 Provider」必须纹丝不动，Δy=${Math.abs(addBoxAfter.y - addBoxBefore.y)}px`).toBeLessThanOrEqual(1);
  void scrolledRight;

  // 4) 显式点击右侧顶部「设为当前使用」-> 才真正触发切换，按钮变为「当前使用中」
  const switchRespP = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/provider/switch'));
  await setActiveBtn.click();
  const switchResp = await switchRespP;
  expect(switchResp.status(), '点击「设为当前使用」须成功调用 /api/provider/switch').toBe(200);
  await expect(panel.getByText(/当前使用中|当前生效/).first(), '切换后右侧顶部须更新为「当前使用中」状态').toBeVisible({ timeout: 8_000 });

  // 5) 点击左侧置顶「+ 添加 Provider」-> 右侧立即切换新建表单且隐藏「设为当前使用」
  const switchedBeforeAdd = switchedCount;
  await addBtn.click();
  await expect(panel.getByRole('button', { name: /设为当前使用/ }), '新建空表单态顶栏须隐藏「设为当前使用」按钮').toHaveCount(0);
  const nameInput = panel.locator('input[placeholder*="名称"], input[name="name"]').first();
  await expect(nameInput, '点击添加 Provider 后右侧须直接呈现新建表单输入框').toBeVisible({ timeout: 8_000 });
  await nameInput.fill('R352-Prov-Gamma');
  const urlInput = panel.locator('input[placeholder*="http"], input[placeholder*="Base"], input[name="baseURL"], input[name="baseUrl"]').first();
  if (await urlInput.isVisible().catch(() => false)) await urlInput.fill('http://127.0.0.1:6739/v1');
  const keyInput = panel.locator('input[type="password"], input[placeholder*="Key"], input[placeholder*="sk-"]').first();
  if (await keyInput.isVisible().catch(() => false)) await keyInput.fill('sk-r352-gamma-9999');
  // OpenAI 兼容协议新建时必填模型 ID
  const modelInput = panel.locator(
    'input[placeholder*="模型"], input[placeholder*="model" i], input[placeholder*="gpt-" i], input[placeholder*="deepseek" i], input[placeholder*="qwen" i], input[name*="model" i], textarea[placeholder*="模型"], textarea[placeholder*="model" i], textarea[name*="model" i]',
  ).first();
  if (await modelInput.isVisible().catch(() => false)) {
    await modelInput.fill('gamma-m1');
  } else {
    const modelByLabel = panel.locator('label, div')
      .filter({ hasText: /模型|Model/i })
      .locator('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="password"]):not([data-testid="settings-search"]), textarea')
      .last();
    await expect(modelByLabel, 'OpenAI 兼容新建表单须提供必填「模型」输入框').toBeVisible({ timeout: 6_000 });
    await modelByLabel.fill('gamma-m1');
  }

  const createRespP = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/custom-providers'));
  const submitBtn = panel.getByRole('button', { name: /保存|创建|添加$/ }).last();
  await submitBtn.click();
  const createResp = await createRespP;
  expect([200, 201], `新建 R352-Prov-Gamma 须返回成功状态码，实测 ${createResp.status()}`).toContain(createResp.status());
  await expect(providerListItem(panel, 'R352-Prov-Gamma'), '提交新 Provider 后须立即出现在左侧列表').toBeVisible({ timeout: 10_000 });
  await findInputWithValue(panel, 'R352-Prov-Gamma', { timeout: 8_000, message: '新建完成后右侧须选中展示 R352-Prov-Gamma' });
  expect(switchedCount, '新建 Provider 严禁静默替换当前生效项').toBe(switchedBeforeAdd);
  await expect(panel.getByRole('button', { name: /设为当前使用/ }).first(), '新建项展示在右侧时顶部须显示「设为当前使用」（未静默替换原生效项）').toBeVisible({ timeout: 6_000 });
  await closeSettingsModal(page);
});

test('T14 [B22 / §2.2] Provider 未保存表单全路径确认框、取消保留/放弃复位、未改不误弹、密钥留空保留、删项回落与公网只读', async ({ page }) => {
  // 确保前置基线确定：Alpha 为当前全局生效项、Beta 为非当前生效项（独立于 T13 执行顺序）
  if (provAId) {
    const resetResp = await srv.api('POST', '/api/provider/switch', { id: provAId });
    expect(resetResp.status, '前置切换 Alpha 为当前生效项须成功').toBe(200);
  }

  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openSettingsModal(page, 'Provider');

  const alphaRow = providerListItem(panel, 'R352-Prov-Alpha');
  const betaRow = providerListItem(panel, 'R352-Prov-Beta');
  await expect(alphaRow).toBeVisible({ timeout: 8_000 });
  await expect(betaRow).toBeVisible({ timeout: 8_000 });

  const confirmDlg = page.locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]:not([data-testid="settings-modal-panel"]):not([data-testid="settings-modal-overlay"])')
    .filter({ hasText: /未保存|放弃/ }).first();

  // 1) 未修改字段直接切换 Provider -> 严禁误弹确认框（切换后停在非当前生效项 R352-Prov-Beta）
  await alphaRow.click();
  await betaRow.click();
  await expect(confirmDlg, '未修改任何字段时切换条目严禁误弹未保存确认框').toHaveCount(0);

  // 2) 编辑非当前生效项 R352-Prov-Beta 字段制造未保存脏态，验证全路径离开确认框（取消保留 / 放弃复位）
  const nameField = await findInputWithValue(panel, 'R352-Prov-Beta', { timeout: 8_000, message: '选中非当前生效项 Beta 后表单须显示名称输入框' });
  await expect(nameField, '选中 Beta 后表单须显示名称输入框').toBeVisible({ timeout: 8_000 });
  await nameField.fill('R352-Prov-Beta-DIRTY');

  // 路径 A：点左侧另一 Provider（Alpha）-> 弹确认框 -> 点「取消」保留脏输入
  await alphaRow.click();
  await expect(confirmDlg, '脏态点击左侧另一 Provider 须先弹出未保存确认框').toBeVisible({ timeout: 6_000 });
  await expect(confirmDlg.getByRole('button', { name: /放弃未保存修改并继续|放弃/ }).first()).toBeVisible();
  await confirmDlg.getByRole('button', { name: /^取消$/ }).first().click();
  await expect(confirmDlg).toBeHidden({ timeout: 5_000 });
  await expect(nameField, '选「取消」后必须保留当前未保存输入').toHaveValue('R352-Prov-Beta-DIRTY');

  // 路径 B：对非当前生效项 Beta 点击右侧顶部可点击的「设为当前使用」-> 必弹确认框 -> 选「放弃未保存修改并继续」-> 表单立即复位为 R352-Prov-Beta 且激活成功
  const activateBtn = panel.getByRole('button', { name: /设为当前使用/ }).first();
  await expect(activateBtn, '非当前生效项 Beta 顶栏须真实展示可点击的「设为当前使用」按钮').toBeVisible({ timeout: 6_000 });
  await expect(activateBtn, '非当前生效项 Beta 的「设为当前使用」按钮须处于可用状态').toBeEnabled();
  const switchRespP = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/provider/switch'));
  await activateBtn.click();
  await expect(confirmDlg, '脏态点击「设为当前使用」须先弹出未保存确认框').toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /放弃未保存修改并继续|放弃/ }).first().click();
  await expect(confirmDlg).toBeHidden({ timeout: 6_000 });
  const switchResp = await switchRespP;
  expect(switchResp.status(), '放弃修改后继续激活 Beta 须成功调用 /api/provider/switch').toBe(200);
  await findInputWithValue(panel, 'R352-Prov-Beta', { timeout: 6_000, message: '放弃修改后表单必须立即复位为已保存名称 R352-Prov-Beta' });
  await expect(panel.getByText(/当前使用中|当前生效/).first(), '激活成功后右侧顶部须更新为「当前使用中」状态').toBeVisible({ timeout: 6_000 });

  // 路径 C：再次制造脏态 -> 切换设置左侧导航其他分类 / 按 Esc 关闭 -> 均弹出确认框，选取消保留，选放弃关闭
  const nameField2 = await findInputWithValue(panel, 'R352-Prov-Beta', { timeout: 6_000, message: '须定位已复位为 R352-Prov-Beta 的名称输入框' });
  await nameField2.fill('R352-Prov-Beta-DIRTY-2');
  await openSettingsCategory(panel, '常规');
  await expect(confirmDlg, '脏态切换设置左导航分类须先弹出未保存确认框').toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /^取消$/ }).first().click();
  await findInputWithValue(panel, 'R352-Prov-Beta-DIRTY-2', { timeout: 6_000, message: '选「取消」后必须保留当前未保存输入' });

  await page.keyboard.press('Escape');
  await expect(confirmDlg, '脏态按 Esc 关闭设置须先弹出未保存确认框').toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /放弃未保存修改并继续|放弃/ }).first().click();
  await expect(panel, '确认放弃修改后设置弹窗须正常关闭').toBeHidden({ timeout: 6_000 });

  // 3) 验证留空密钥编辑保存与删除当前查看项后自动安全回落（使用临时专用 Provider，避免影响 Alpha/Beta）
  const tempRes = await srv.api('POST', '/api/custom-providers', {
    name: 'R352-Prov-TempDel',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6739/v1',
    apiKey: 'sk-r352-tempdel-KEEP4433',
    models: ['temp-m1'],
  });
  expect([200, 201]).toContain(tempRes.status);
  const tempId = tempRes.json?.provider?.id || tempRes.json?.id;
  expect(tempId).toBeTruthy();

  await page.reload({ waitUntil: 'domcontentloaded' });
  const panel2 = await openSettingsModal(page, 'Provider');
  const tempRow = providerListItem(panel2, 'R352-Prov-TempDel');
  await expect(tempRow, '左侧列表须列出临时 Provider R352-Prov-TempDel').toBeVisible({ timeout: 8_000 });
  await tempRow.click();

  const tempNameInput = await findInputWithValue(panel2, 'R352-Prov-TempDel', { timeout: 8_000, message: '选中临时项后须显示名称输入框' });
  await tempNameInput.fill('R352-Prov-TempDel-Renamed');
  const savePutP = page.waitForResponse((r) => r.request().method() === 'PUT' && urlMatchesPath(r.url(), `/api/custom-providers/${tempId}`));
  await panel2.getByRole('button', { name: /^保存$|保存修改/ }).first().click();
  const savePutResp = await savePutP;
  expect(savePutResp.status(), '编辑自定义 Provider 留空密钥字段保存须成功返回 200').toBe(200);
  await expect(providerListItem(panel2, 'R352-Prov-TempDel-Renamed'), '留空密钥重命名保存后左侧列表须更新名称').toBeVisible({ timeout: 8_000 });

  // 删除当前正在查看的自定义项 -> 消失且右侧自动回落选中仍存活项不留悬空表单
  const delResponses = [];
  const onDelResp = (res) => {
    if (res.request().method() === 'DELETE') delResponses.push({ url: res.url(), status: res.status() });
  };
  page.on('response', onDelResp);
  const delBtn = panel2.getByRole('button', { name: /^删除$|删除配置|删除\s*Provider|删除此/i }).last();
  await expect(delBtn, '编辑既有自定义 Provider 须提供删除按钮').toBeVisible({ timeout: 6_000 });
  await delBtn.scrollIntoViewIfNeeded();
  await delBtn.click();
  const delConfirmDlg = page.locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]:not([data-testid="settings-modal-panel"]):not([data-testid="settings-modal-overlay"])')
    .filter({ hasText: /删除|移除/ }).first();
  const inlineDelConfirm = panel2.getByRole('button', { name: /确认删除|确定删除|确认移除|再点确认|再次点击|^确认$|^确定$/ }).last();
  if (await delConfirmDlg.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await delConfirmDlg.getByRole('button', { name: /确认删除|确定删除|^确认$|^确定$|^删除$/ }).last().click();
  } else if (await inlineDelConfirm.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await inlineDelConfirm.click();
  }
  await expect.poll(
    () => delResponses.some((r) => urlMatchesPath(r.url, `/api/custom-providers/${encodeURIComponent(tempId)}`) && r.status === 200),
    {
      timeout: 6_000,
      message: `删除当前查看项须触发 DELETE /api/custom-providers/${tempId} 返回 200，实测 ${JSON.stringify(delResponses)}`,
    },
  ).toBe(true);
  page.off('response', onDelResp);
  await expect(panel2.getByText('R352-Prov-TempDel-Renamed'), '删除后该条目须从左侧列表移除').toHaveCount(0, { timeout: 8_000 });
  await expect(providerListItem(panel2, 'R352-Prov-Alpha'), '删项后其余存活 Provider 仍须展示并可安全回落').toBeVisible({ timeout: 6_000 });
  await closeSettingsModal(page);

  // 恢复 Alpha 为当前生效项，保持后续基线干净
  if (provAId) {
    await srv.api('POST', '/api/provider/switch', { id: provAId });
  }

  // 4) 公网受限态：Provider 页可点击左侧只读查看脱敏概要（零明文密钥），写/激活/删除/添加按钮全禁用
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);
  const tun = await srv.startTunnelAndLogin('standard', 'r352-t14-remote', 'R352!T14Remote#2026', '203.0.113.64');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    const rPanel = await openSettingsModal(page, 'Provider');
    const rAlpha = providerListItem(rPanel, 'R352-Prov-Alpha');
    await expect(rAlpha).toBeVisible({ timeout: 8_000 });
    await rAlpha.click();
    await page.waitForTimeout(150);
    const fullText = await rPanel.innerText();
    expect(fullText, '公网受限态 Provider 页严禁展示任何明文密钥').not.toContain(SECRET_A);
    expect(fullText).not.toContain(SECRET_B);

    for (const btnRe of [/\+?\s*添加\s*Provider/i, /设为当前使用/, /^保存$/, /^删除$/]) {
      const b = rPanel.getByRole('button', { name: btnRe }).first();
      if (await b.count() > 0 && await b.isVisible().catch(() => false)) {
        expect(await b.isDisabled(), `公网受限态按钮 ${btnRe} 必须处于禁用态`).toBe(true);
      }
    }
    await closeSettingsModal(page);
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T15 [B26 / B27 / B28 / B29 / B30 / B31 / B48] 关于页 4 条项目外链、全站零旧品牌与零 Emoji 及 5 大板块使用指引（含键盘/IME/收起态）', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  await openSessionByTitle(page, mainSess.title, { workspaceName: ws.name, waitText: 'R352_SETTINGS_MAIN_READY' });

  // 1) 设置「关于」页：展示 4 项项目与文档链接（仓库主页/使用文档/更新日志/问题反馈），零旧品牌名
  const panel = await openSettingsModal(page, '关于');
  const aboutNonCode = await panel.evaluate((el) => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('code, pre').forEach((n) => n.remove());
    return clone.innerText || clone.textContent || '';
  });
  expect(aboutNonCode, '关于页说明不得含旧品牌名').not.toMatch(OLD_BRAND_RE);

  const links = await panel.evaluate(() => [...document.querySelectorAll('[data-testid="settings-modal-panel"] a[href]')].map((a) => ({
    href: a.getAttribute('href') || '',
    text: (a.textContent || '').trim(),
    rel: a.getAttribute('rel') || '',
    target: a.getAttribute('target') || '',
  })));
  const ghLinks = links.filter((l) => l.href.includes('github.com/wsxwj123/claude-gui'));
  expect(ghLinks.length, `关于页须展示 4 项 GitHub 项目外链（主页/文档/日志/反馈），实测 ${JSON.stringify(ghLinks)}`).toBeGreaterThanOrEqual(4);
  expect(ghLinks.some((l) => /github\.com\/wsxwj123\/claude-gui\/?$/.test(l.href)), '须含 GitHub 仓库主页链接').toBe(true);
  expect(ghLinks.some((l) => /readme|blob|tree|#readme/i.test(l.href) || /文档/.test(l.text)), '须含使用文档链接').toBe(true);
  expect(ghLinks.some((l) => /releases/i.test(l.href) || /更新日志/.test(l.text)), '须含更新日志 Releases 链接').toBe(true);
  expect(ghLinks.some((l) => /issues/i.test(l.href) || /反馈/.test(l.text)), '须含问题反馈 Issues 链接').toBe(true);
  for (const l of ghLinks) {
    if (l.target === '_blank') {
      expect(l.rel, `外开链接 ${l.href} 须含 noopener 防上下文泄露`).toMatch(/noopener/i);
    }
  }

  // 检查「权限」页高危项仍保留风险提示，全设置页无旧品牌名与无 Emoji
  await openSettingsCategory(panel, '权限');
  await expect(panel, '高危权限项须保留简短风险提示').toContainText(/风险|慎用|自动|放任|跳过/);
  await closeSettingsModal(page);

  // 2) 全站主界面零旧品牌名、零旧冗长术语、零 UI Emoji
  const chromeScan = await page.evaluate((emojiSrc) => {
    const emojiRe = new RegExp(emojiSrc, 'u');
    const badEmoji = [];
    const texts = [];
    for (const rootSel of ['[data-cgui="sidebar"]', '[data-cgui="topbar"]']) {
      const root = document.querySelector(rootSel);
      if (!root) continue;
      texts.push(root.innerText || '');
      for (const el of root.querySelectorAll('button, a, span')) {
        const t = (el.textContent || '').trim();
        if (t && emojiRe.test(t)) badEmoji.push(t.slice(0, 32));
      }
    }
    return { badEmoji, text: texts.join('\n') };
  }, EMOJI_RE.source);
  expect(chromeScan.badEmoji, `主界面严禁出现 UI Emoji: ${JSON.stringify(chromeScan.badEmoji)}`).toEqual([]);
  expect(chromeScan.text, '主界面严禁出现旧品牌名').not.toMatch(OLD_BRAND_RE);
  expect(chromeScan.text, '主界面严禁残留「一键新建隔离 Worktree 会话」旧冗长术语').not.toMatch(/一键新建隔离|隔离\s*Worktree/);

  // 3) 点击顶栏「指引」-> 精确收敛为 5 大板块导览，键盘左右翻页、IME 守卫与 Esc 单层关闭
  const guideBtn = page.locator('[data-cgui="topbar"]').getByRole('button', { name: /指引/ }).first();
  await expect(guideBtn).toBeVisible();
  await guideBtn.click();

  const guideDlg = page.getByRole('dialog').first();
  await expect(guideDlg, '点击指引须呈现导览浮层').toBeVisible({ timeout: 8_000 });
  const step1Text = await guideDlg.innerText();
  expect(step1Text, '导览浮层须明确标注 5 步总步数（如 1 / 5）').toMatch(/1\s*\/\s*5|第\s*1\s*步/);
  expect(step1Text, '导览文案不得残留旧品牌名').not.toMatch(OLD_BRAND_RE);

  // 说明卡完整落在视口内不溢出
  const dlgBox = await measureBox(guideDlg, '指引导览卡片');
  const vp = page.viewportSize();
  expect(dlgBox.x >= 0 && dlgBox.y >= 0 && dlgBox.x + dlgBox.width <= vp.width + 2 && dlgBox.y + dlgBox.height <= vp.height + 2, '指引说明卡须完整落在视口内').toBe(true);

  // 右方向键翻至第 2 步，左方向键回到第 1 步，再连续翻完 5 步到完成
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(120);
  await expect(guideDlg, '按右方向键须翻至第 2 步').toContainText(/2\s*\/\s*5|顶部工具栏|工具栏/);

  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(120);
  await expect(guideDlg, '按左方向键须退回第 1 步').toContainText(/1\s*\/\s*5|左侧栏|快捷/);

  // IME 组字态下按 Escape 不得误关指引浮层
  await dispatchImeKey(guideDlg, 'Escape', 'isComposing');
  await page.waitForTimeout(120);
  await expect(guideDlg, 'IME 组字态按 Esc 不得误关闭指引导览').toBeVisible();

  // 正常翻至第 5 步并点「完成」
  for (let step = 2; step <= 5; step += 1) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
  }
  await expect(guideDlg, '翻至末步须显示 5 / 5 板块内容').toContainText(/5\s*\/\s*5|设置中心|协作画布|画布/);
  const finishBtn = guideDlg.getByRole('button', { name: /完成|开始使用/ }).first();
  await expect(finishBtn, '第 5 步须显示「完成」按钮').toBeVisible({ timeout: 5_000 });
  await finishBtn.click();
  await expect(guideDlg, '点击完成后指引浮层须关闭').toBeHidden({ timeout: 6_000 });

  // 4) 收起左侧栏状态下重新打开「指引」并按 Esc 立即关闭，不锁死界面
  const collapseBtn = page.locator('[data-cgui="sidebar"], [data-cgui="topbar"]').getByRole('button', { name: /收起侧栏|收起左侧栏|隐藏侧栏/ }).first();
  await collapseBtn.click();
  await guideBtn.click();
  await expect(guideDlg, '收起左栏态打开指引须正常显示且不锁死').toBeVisible({ timeout: 6_000 });
  await page.keyboard.press('Escape');
  await expect(guideDlg, '按 Esc 须立即关闭指引导览恢复可交互').toBeHidden({ timeout: 6_000 });
  await page.getByTestId('collapsed-topbar-controls').getByRole('button', { name: /展开侧栏|展开左侧栏|打开侧栏/ }).first().click();
});
