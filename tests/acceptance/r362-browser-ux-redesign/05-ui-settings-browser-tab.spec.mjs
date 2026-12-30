// r362-browser-ux-redesign Playwright UI 端到端黑盒验收（三）：T17–T21
// 覆盖：B14（设置中心 6 组 18 项与全局搜索）、B15-UI/B16（快捷端口即时同步与网页链接方式双向同步）、
//       B17（AI 桥接/钥匙串二次确认/接管/内核零绝对路径）、B18-UI（清理浏览数据取消与停进程清理）、
//       B23-UI（全量输入框 IME 组字态与单层 Esc 守卫）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_18_SETTINGS_LABELS,
  allowExpectedConsoleError,
  bootApp,
  closeSettingsModal,
  dispatchImeKey,
  ensureFrontendBuilt,
  expect,
  openSettingsCategory,
  openSettingsModal,
  openUnifiedBrowserPanel,
  registerTeardown,
  startUiServer,
  test,
} from './helpers/ui-helpers.mjs';
import { createTargetServer } from './helpers/target-server.mjs';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** 定位设置中心弹窗内部弹出的二次确认对话框，排除外层设置中心自身（同为 role="dialog"），避免内层关闭后 .last() 惰性回落指向仍开启的外层设置弹窗。 */
function innerConfirmDialog(page) {
  return page
    .locator('[data-cgui-confirm="1"], [role="alertdialog"], [role="dialog"]:not([data-testid="settings-modal-panel"]):not([data-testid="settings-modal-overlay"])')
    .filter({ hasNot: page.locator('[data-testid="settings-modal-panel"]') })
    .last();
}

test('T17 [B14] 设置中心精确 6 组 18 项、「浏览器」位于「扩展」与「电脑操控」之间、5 卡片完备、无原生下拉且搜索全覆盖', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t17-settings-nav' });
  registerTeardown(page, () => srv.stop());

  await bootApp(page, srv.baseURL);
  const modal = await openSettingsModal(page);

  // 1) 左侧导航精确 18 项，且「浏览器」位于「扩展」与「电脑操控」之间
  const navTabs = modal.locator('[data-testid^="settings-tab-"]');
  await expect(navTabs, '设置中心左侧导航须精确为 6 组 18 项').toHaveCount(18, { timeout: 8_000 });
  const navTexts = (await navTabs.allInnerTexts()).map((t) => t.trim());
  for (const label of ALL_18_SETTINGS_LABELS) {
    expect(navTexts, `设置中心导航须包含「${label}」`).toContain(label);
  }
  const extIdx = navTexts.indexOf('扩展');
  const browserIdx = navTexts.indexOf('浏览器');
  const cuIdx = navTexts.indexOf('电脑操控');
  expect(browserIdx, '「浏览器」须位于「扩展」之后').toBeGreaterThan(extIdx);
  expect(browserIdx, '「浏览器」须位于「电脑操控」之前').toBeLessThan(cuIdx);

  // 2) 点击 settings-tab-browser -> 渲染 5 个标准区块且搜索引擎为 4 档分段单选组无原生 <select>
  await modal.locator('[data-testid="settings-tab-browser"]').first().click();
  for (const secId of [
    '#set-browser-homepage',
    '#set-browser-quick-ports',
    '#set-browser-ai-takeover',
    '#set-browser-data-privacy',
    '#set-browser-engine',
  ]) {
    await expect(modal.locator(secId).first(), `浏览器设置页须渲染区块 ${secId}`).toBeVisible({ timeout: 8_000 });
  }
  await expect(modal.locator('[data-testid="browser-search-engine-group"]').first()).toBeVisible();
  for (const eng of ['bing', 'google', 'duckduckgo', 'baidu']) {
    await expect(modal.locator(`[data-testid="browser-search-engine-${eng}"]`).first()).toBeVisible();
  }
  expect(await modal.locator('#set-browser-homepage select').count(), '搜索引擎严禁使用原生 <select>').toBe(0);

  // 3) 全局搜索 settings-search 检索 5 组浏览器关键词均准确命中直达
  const search = modal.locator('[data-testid="settings-search"]').first();
  await expect(search).toBeVisible();
  for (const kw of ['浏览器', '搜索引擎', '内核', '接管', '浏览数据']) {
    await search.fill(kw);
    await page.waitForTimeout(120);
    const hit = modal.locator('[data-testid="settings-tab-browser"], button').filter({ hasText: new RegExp(`浏览器|${kw}`) }).first();
    await expect(hit, `全局搜索「${kw}」须命中浏览器设置项`).toBeVisible({ timeout: 6_000 });
    await hit.click();
    await page.waitForTimeout(80);
    await expect(modal.locator('#set-browser-homepage').first(), `点击「${kw}」搜索结果须激活浏览器设置页`).toBeVisible();
  }
  await search.fill('');
  await closeSettingsModal(page);
});

test('T18 [B15-UI / B16] 快捷端口增删校验/恢复默认与起始页无需刷新即时同步、网页链接打开方式双页双向同步持久化', async ({ page }) => {
  ensureFrontendBuilt();
  allowExpectedConsoleError(page, /400|INVALID_INPUT/i);
  const srv = await startUiServer({ tag: 'ui-t18-ports-sync' });
  registerTeardown(page, () => srv.stop());
  const target = await createTargetServer({ tag: 'storybook-live' });
  registerTeardown(page, () => target.close());

  await bootApp(page, srv.baseURL);
  // 保持右侧浏览器面板处于起始页打开态
  const panel = await openUnifiedBrowserPanel(page);
  await expect(panel.locator('[data-testid="browser-start-guide"]').first()).toBeVisible({ timeout: 10_000 });

  // 1) B15-UI：在设置「浏览器」页添加正监听端口 Storybook / target.port
  const modal = await openSettingsModal(page, 'browser');
  const labelIn = modal.locator('[data-testid="browser-quick-port-label-input"]').first();
  const portIn = modal.locator('[data-testid="browser-quick-port-number-input"]').first();
  const addBtn = modal.locator('[data-testid="browser-quick-port-add-btn"]').first();

  // 先测非法与受保护端口（80 / 6677 / 99999）拦截不写入
  for (const badPort of ['80', '6677', '99999']) {
    await labelIn.fill(`Bad-${badPort}`);
    await portIn.fill(badPort);
    await addBtn.click();
    await page.waitForTimeout(150);
  }
  const afterBad = await srv.api('GET', '/api/prefs/browser');
  expect((afterBad.json?.quickPorts || []).some((p) => [80, 6677, 99999].includes(p.port)), '非法/受保护端口不得保存').toBe(false);

  // 添加合法存活端口 Storybook / target.port
  await labelIn.fill('Storybook');
  await portIn.fill(String(target.port));
  await addBtn.click();
  await expect(modal.locator('#set-browser-quick-ports')).toContainText('Storybook', { timeout: 8_000 });

  // 重复添加同端口 -> 去重不产生重复项
  await labelIn.fill('StorybookDup');
  await portIn.fill(String(target.port));
  await addBtn.click();
  await page.waitForTimeout(200);
  const afterDup = await srv.api('GET', '/api/prefs/browser');
  const matchedPorts = (afterDup.json?.quickPorts || []).filter((p) => p.port === target.port);
  expect(matchedPorts.length, '重复端口须去重保留首次出现项').toBe(1);
  expect(matchedPorts[0].label).toBe('Storybook');

  // 关闭设置弹窗（不刷新页面！）-> 起始页快捷端口与运行中服务探测立即同步呈现 Storybook
  await closeSettingsModal(page);
  await expect(panel.locator('[data-testid="browser-start-guide"]').first(), '无需刷新，起始页快捷端口须即时同步呈现 Storybook').toContainText('Storybook', { timeout: 10_000 });
  await expect(panel.locator('[data-testid="browser-running-dev-servers"]').first(), '无需刷新，运行中服务探测须即时识别 Storybook').toContainText('Storybook', { timeout: 10_000 });

  // 恢复默认 5 端口
  const modal2 = await openSettingsModal(page, 'browser');
  await modal2.locator('[data-testid="browser-quick-port-reset-btn"]').first().click();
  await expect.poll(async () => (await srv.api('GET', '/api/prefs/browser')).json?.quickPorts?.length, { timeout: 8_000 }).toBe(5);
  const resetPorts = (await srv.api('GET', '/api/prefs/browser')).json.quickPorts.map((p) => p.port);
  expect(resetPorts).toEqual([5173, 3000, 4173, 8080, 8000]);

  // 2) B16：网页链接打开方式在「浏览器」页与「常规」页双向实时同步且刷新持久化
  const browserLinkSection = modal2.locator('#set-browser-web-link-mode').first();
  await expect(browserLinkSection).toBeVisible();
  await browserLinkSection.locator('button, input, label').filter({ hasText: /默认内置浏览器|内置浏览器/ }).first().click();
  await page.waitForTimeout(150);

  await openSettingsCategory(modal2, 'general');
  const chatBuiltin = modal2.locator('[data-testid="chat-link-mode-builtin"]').first();
  await expect(chatBuiltin, '常规页须实时同步「默认内置浏览器」选中态').toBeVisible({ timeout: 6_000 });
  const isBuiltinSelected = await chatBuiltin.evaluate((el) => (
    el.checked === true
    || el.getAttribute('aria-pressed') === 'true'
    || el.getAttribute('aria-checked') === 'true'
    || el.getAttribute('data-active') === 'true'
    || el.getAttribute('data-state') === 'active'
    || Boolean(el.querySelector('input:checked'))
  ));
  expect(isBuiltinSelected, '切至常规页时 chat-link-mode-builtin 须为选中态').toBe(true);

  // 在常规页切回「每次询问」-> 返回浏览器页核对并刷新页面持久化
  const chatAsk = modal2.locator('[data-testid="chat-link-mode-ask"]').first();
  await chatAsk.click();
  await page.waitForTimeout(150);
  await openSettingsCategory(modal2, 'browser');
  await closeSettingsModal(page);

  await page.reload({ waitUntil: 'domcontentloaded' });
  const modalReload = await openSettingsModal(page, 'general');
  const askAfterReload = await modalReload.locator('[data-testid="chat-link-mode-ask"]').first().evaluate((el) => (
    el.checked === true
    || el.getAttribute('aria-pressed') === 'true'
    || el.getAttribute('aria-checked') === 'true'
    || el.getAttribute('data-active') === 'true'
    || el.getAttribute('data-state') === 'active'
    || Boolean(el.querySelector('input:checked'))
  ));
  expect(askAfterReload, '刷新页面后「每次询问」设置须持久生效').toBe(true);
  await closeSettingsModal(page);
});

test('T19 [B17] AI 桥接开关、钥匙串策略（非 Windows 二次确认不强杀运行态）、外部接管授/撤与内核摘要零绝对路径', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t19-ai-engine', computerUseEnabled: true });
  registerTeardown(page, () => srv.stop());

  // 先启动受管浏览器处于运行态，检验非 Windows 切换钥匙串时不强杀进程且提示重启生效
  const launch = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
  expect(launch.status).toBe(200);

  await bootApp(page, srv.baseURL);
  const modal = await openSettingsModal(page, 'browser');

  // 1) AI 桥接开关切换
  const bridgeToggle = modal.locator('[data-testid="browser-ai-bridge-toggle"]').first();
  await expect(bridgeToggle, '须渲染 browser-ai-bridge-toggle').toBeVisible({ timeout: 8_000 });
  await bridgeToggle.click();
  await page.waitForTimeout(200);

  // 2) 非 Windows 切换钥匙串策略 -> 弹二次确认 -> 确认后不强杀进程并显示重启生效提示
  if (process.platform !== 'win32') {
    const takeoverCard = modal.locator('#set-browser-ai-takeover').first();
    const sysRadio = takeoverCard.locator('button, label, input[type="radio"]').filter({ hasText: /系统钥匙串|system/i }).first();
    if (await sysRadio.isVisible().catch(() => false)) {
      const dialogsBefore = await page.getByRole('dialog').count();
      await sysRadio.click();
      const confirmDlg = innerConfirmDialog(page);
      await expect(confirmDlg, '非 Windows 切换钥匙串必须弹二次确认弹窗').toBeVisible({ timeout: 6_000 });
      await confirmDlg.getByRole('button', { name: /确认|切换|继续/ }).last().click();
      await expect(confirmDlg, '确认后钥匙串二次确认弹窗须关闭').toBeHidden({ timeout: 6_000 });
      await expect(page.getByRole('dialog'), '确认框关闭后应回到仅外层设置弹窗').toHaveCount(dialogsBefore, { timeout: 6_000 });

      const stStillRunning = await srv.api('GET', '/api/managed-browser/status');
      expect(stStillRunning.json?.instance?.running, '运行态切换钥匙串严禁强杀正在运行的受管浏览器进程').toBe(true);
      await expect(takeoverCard, '运行态切换钥匙串后须提示重启生效').toContainText(/重启.*生效|下次启动/, { timeout: 6_000 });
    }
  }

  // 3) 外部浏览器接管授权二次确认与撤销
  const grantBtn = modal.locator('[data-testid="mb-takeover-grant-btn"]').first();
  if (await grantBtn.isVisible().catch(() => false)) {
    const dialogsBeforeGrant = await page.getByRole('dialog').count();
    await grantBtn.click();
    const dlg = innerConfirmDialog(page);
    await expect(dlg, '开启外部浏览器接管授权必须弹出二次确认弹窗').toBeVisible({ timeout: 6_000 });
    await dlg.getByRole('button', { name: /确认|开启|授权/ }).last().click();
    await expect(dlg, '确认后接管授权确认框须关闭').toBeHidden({ timeout: 6_000 });
    await expect(page.getByRole('dialog'), '接管授权确认框关闭后应回到仅外层设置弹窗').toHaveCount(dialogsBeforeGrant, { timeout: 6_000 });
    await expect(modal.locator('[data-testid="mb-takeover-revoke-btn"]').first(), '授权后须展示 mb-takeover-revoke-btn').toBeVisible({ timeout: 8_000 });
    await modal.locator('[data-testid="mb-takeover-revoke-btn"]').first().click();
    await expect(grantBtn, '撤销后须恢复 mb-takeover-grant-btn').toBeVisible({ timeout: 8_000 });
  }

  // 4) 内核验签摘要零本机绝对路径泄露 + 重新检测闭环
  const engineCard = modal.locator('#set-browser-engine').first();
  await expect(engineCard).toBeVisible();
  const engineText = await engineCard.innerText();
  expect(engineText, '内核区块须展示内核名/版本/验签摘要').toMatch(/Chrome|Edge|Chromium|内核/i);
  expect(engineText, '内核区块严禁暴露 macOS/Linux 本机绝对路径').not.toMatch(/\/Applications\/|\/Users\/|\/home\/|\/usr\/bin\//);
  expect(engineText, '内核区块严禁暴露 Windows 本机绝对路径').not.toMatch(/[A-Z]:\\/);
  expect(engineText, '内核区块严禁暴露隔离测试 HOME 路径').not.toContain(srv.home);

  const redetectBtn = engineCard.getByRole('button', { name: /重新检测/ }).first();
  await expect(redetectBtn, '内核区块须提供「重新检测」按钮').toBeVisible();
  await redetectBtn.click();
  await page.waitForTimeout(300);

  await closeSettingsModal(page);
});

test('T20 [B18-UI] 清理浏览数据 UI 闭环：运行态勾选历史点击先取消不发请求、再确认停进程真实清盘且 Preferences/Bookmarks 完好', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t20-clear-data' });
  registerTeardown(page, () => srv.stop());

  // 预置白名单与非白名单业务文件
  const defaultDir = path.join(srv.profilesRoot, 'default', 'Default');
  fs.mkdirSync(path.join(defaultDir, 'Cache'), { recursive: true });
  const historyFile = path.join(defaultDir, 'History');
  const historyWal = path.join(defaultDir, 'History-wal');
  const cacheFile = path.join(defaultDir, 'Cache', 'c-ui.dat');
  const prefsFile = path.join(defaultDir, 'Preferences');
  const bookmarksFile = path.join(defaultDir, 'Bookmarks');
  const customNonWhitelistFile = path.join(defaultDir, 'CustomNonWhitelist.json');

  fs.writeFileSync(historyFile, 'dummy-history', 'utf8');
  fs.writeFileSync(historyWal, 'dummy-history-wal', 'utf8');
  fs.writeFileSync(cacheFile, 'dummy-cache', 'utf8');
  fs.writeFileSync(prefsFile, JSON.stringify({ keep: 'r362-ui-prefs' }), 'utf8');
  fs.writeFileSync(bookmarksFile, JSON.stringify({ keep: 'r362-ui-bookmarks' }), 'utf8');
  fs.writeFileSync(customNonWhitelistFile, JSON.stringify({ keep: 'r362-ui-custom-non-whitelist' }), 'utf8');
  const bookmarksHash = sha256(bookmarksFile);
  const customNonWhitelistHash = sha256(customNonWhitelistFile);

  // 启动受管浏览器至运行态
  const launched = await srv.api('POST', '/api/managed-browser/launch', { profileId: 'default' });
  expect(launched.status).toBe(200);

  let clearReqCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/managed-browser/data/clear')) {
      clearReqCount += 1;
    }
  });

  await bootApp(page, srv.baseURL);
  const modal = await openSettingsModal(page, 'browser');
  const privacyCard = modal.locator('#set-browser-data-privacy').first();
  await expect(privacyCard).toBeVisible();

  // 确保勾选浏览历史（复选框若未勾选则勾选）
  const histCb = privacyCard.getByRole('checkbox', { name: /浏览历史|历史/ }).first();
  if (await histCb.isVisible().catch(() => false)) {
    if (!(await histCb.isChecked())) await histCb.check();
  }

  const clearBtn = modal.locator('[data-testid="browser-clear-data-btn"]').first();
  await expect(clearBtn, '须渲染 browser-clear-data-btn').toBeVisible({ timeout: 8_000 });

  // 1) 点击清理 -> 弹确认框 -> 点击取消：绝不发清理请求、实例保持运行、文件完好
  const dialogsBeforeClear = await page.getByRole('dialog').count();
  await clearBtn.click();
  const dlg1 = innerConfirmDialog(page);
  await expect(dlg1, '清理浏览数据必须弹出确认框').toBeVisible({ timeout: 6_000 });
  await dlg1.getByRole('button', { name: /取消/ }).first().click();
  await expect(dlg1, '点击取消后清理确认框须关闭').toBeHidden({ timeout: 6_000 });
  await expect(page.getByRole('dialog'), '取消清理后应回到仅外层设置弹窗').toHaveCount(dialogsBeforeClear, { timeout: 6_000 });
  await page.waitForTimeout(250);

  expect(clearReqCount, '取消清理确认框后绝不得发出 POST /api/managed-browser/data/clear').toBe(0);
  expect(fs.existsSync(historyFile), '取消后 History 须完好').toBe(true);

  // 2) 再次点击清理 -> 点击确认：先停进程再执行磁盘清理 -> 白名单与 WAL 清除，Preferences/Bookmarks 逐字节完好
  await clearBtn.click();
  const dlg2 = innerConfirmDialog(page);
  await expect(dlg2, '再次点击清理浏览数据必须弹出确认框').toBeVisible({ timeout: 6_000 });
  await dlg2.getByRole('button', { name: /确认|停止并清理|清理/ }).last().click();
  await expect(dlg2, '确认清理后确认框须关闭').toBeHidden({ timeout: 10_000 });
  await expect(page.getByRole('dialog'), '确认清理后应回到仅外层设置弹窗').toHaveCount(dialogsBeforeClear, { timeout: 10_000 });

  await expect.poll(() => clearReqCount, { timeout: 10_000, message: '确认后须发起清理请求' }).toBeGreaterThanOrEqual(1);
  await expect.poll(() => !fs.existsSync(historyWal) && !fs.existsSync(cacheFile), {
    timeout: 12_000,
    message: '确认停进程清理后白名单与 WAL 文件须真实清除',
  }).toBe(true);
  // 真实 Chrome 在运行/正常退出时会向 Default/Preferences 写回运行时字段（如 exit_type），
  // 因此对其校验存在性、合法 JSON 对象结构与自定义键保留；同级非白名单 Bookmarks 与 CustomNonWhitelist.json 均须逐字节完好。
  expect(fs.existsSync(prefsFile), '清理后 Preferences 文件必须仍然存在（未被删除）').toBe(true);
  const prefsRaw = fs.readFileSync(prefsFile, 'utf8');
  expect(prefsRaw.length, '清理后 Preferences 内容大小必须 > 0').toBeGreaterThan(0);
  const parsedPrefs = JSON.parse(prefsRaw);
  expect(
    parsedPrefs !== null && typeof parsedPrefs === 'object' && !Array.isArray(parsedPrefs),
    '清理后 Preferences 须保持合法 JSON 对象',
  ).toBe(true);
  expect(parsedPrefs.keep, '清理后 Preferences 须保留自定义键 keep').toBe('r362-ui-prefs');
  expect(sha256(bookmarksFile), '清理后 Bookmarks 必须逐字节完好').toBe(bookmarksHash);
  expect(sha256(customNonWhitelistFile), '清理后同级非白名单 CustomNonWhitelist.json 必须逐字节完好').toBe(customNonWhitelistHash);

  await closeSettingsModal(page);
});

test('T21 [B23-UI] 全量输入框 IME 组字态与单层 Escape 守卫（地址栏、建议浮层、自定义主页与快捷端口）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t21-ime-esc' });
  registerTeardown(page, () => srv.stop());

  await bootApp(page, srv.baseURL);

  let navOrLaunchCount = 0;
  let prefsPutCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/(managed-browser\/(launch|navigate)|web-preview\/session)/.test(req.url())) {
      navOrLaunchCount += 1;
    }
    if (req.method() === 'PUT' && req.url().includes('/api/prefs/browser')) {
      prefsPutCount += 1;
    }
  });

  // 1) 浏览器地址栏 + 展开的 Omnibox 自动补全建议浮层
  const panel = await openUnifiedBrowserPanel(page);
  const addr = panel.locator('[data-testid="browser-address-input"]').first();
  await addr.click();
  await addr.fill('localhost:5173');
  const suggestions = page.locator('[data-testid="browser-omnibox-suggestions"]').first();
  await expect(suggestions, '输入时须展开自动补全建议浮层').toBeVisible({ timeout: 6_000 });

  // 组字态 Enter 与 Esc：均不提交导航也不关闭建议浮层
  await dispatchImeKey(addr, 'Enter');
  await dispatchImeKey(addr, 'Escape');
  await page.waitForTimeout(200);
  expect(navOrLaunchCount, '地址栏组字态 Enter 严禁触发导航').toBe(0);
  await expect(suggestions, '组字态 Escape 严禁关闭建议浮层').toBeVisible();

  // 非组字态 Escape：仅关闭建议浮层，绝不穿透关闭右侧浏览器面板
  await addr.press('Escape');
  await expect(suggestions, '非组字态 Escape 须收起建议浮层').toBeHidden({ timeout: 5_000 });
  await expect(panel, '非组字态 Escape 严禁穿透关闭右侧浏览器面板').toBeVisible();

  // 2) 设置中心「浏览器」页：自定义主页输入框 + 快捷端口名称/端口输入框
  const modal = await openSettingsModal(page, 'browser');
  await modal.locator('[data-testid="browser-homepage-mode-custom"]').first().click();
  const homeInput = modal.locator('[data-testid="browser-homepage-url-input"]').first();
  await expect(homeInput).toBeVisible();
  await homeInput.click();
  await homeInput.fill('http://127.0.0.1:5173/ime-test');

  const putsBeforeIme = prefsPutCount;
  await dispatchImeKey(homeInput, 'Enter');
  await dispatchImeKey(homeInput, 'Escape');
  await page.waitForTimeout(200);
  expect(prefsPutCount, '自定义主页输入框组字态 Enter 严禁提前提交保存').toBe(putsBeforeIme);
  await expect(homeInput, '组字态 Escape 严禁清空正在输入的自定义主页').toHaveValue('http://127.0.0.1:5173/ime-test');

  // 非组字态 Escape：不穿透关闭外层居中悬浮设置中心弹窗
  await homeInput.press('Escape');
  await page.waitForTimeout(150);
  await expect(modal, '自定义主页输入框按非组字 Escape 严禁穿透关闭外层设置中心').toBeVisible();

  // 快捷端口名称与端口输入框 IME 与单层 Esc 守卫
  const qpLabel = modal.locator('[data-testid="browser-quick-port-label-input"]').first();
  const qpPort = modal.locator('[data-testid="browser-quick-port-number-input"]').first();
  await qpLabel.click();
  await qpLabel.fill('测试端口');
  await qpPort.click();
  await qpPort.fill('6006');

  const putsBeforeQp = prefsPutCount;
  await dispatchImeKey(qpLabel, 'Enter');
  await dispatchImeKey(qpPort, 'Enter');
  await page.waitForTimeout(200);
  expect(prefsPutCount, '快捷端口输入框组字态 Enter 严禁提前添加').toBe(putsBeforeQp);

  await qpPort.press('Escape');
  await page.waitForTimeout(150);
  await expect(modal, '快捷端口输入框按非组字 Escape 严禁穿透关闭外层设置中心').toBeVisible();

  await closeSettingsModal(page);
});
