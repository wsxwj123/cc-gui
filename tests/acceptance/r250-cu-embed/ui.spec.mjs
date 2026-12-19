// r250 页面:电脑操控卡片状态提示、安装态与开关确认框、确认卡、授权面板行与撤销、刷新恢复与卸载。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { manifest, parseMcpFromArgv, startAccessServer, readJson, sleep, waitFor } from './helpers/backend.mjs';
import { seedWorkspace, cuRuntimeDir } from './helpers/fixtures.mjs';
import { api, resetMain, enableMain, mainToken, expectError, grantsFile, stateFile } from './helpers/common.mjs';
import { openMcpPanel, openFreshSession, waitSpawnForCwd, dialogLoc, reloadApp, TESTID } from './helpers/runtime.mjs';

const baseStatus = (o = {}) => ({
  platform: 'darwin', supported: true, reason: null, runtimeLock: null, enabled: false, appIdKind: 'bundleId',
  runtimeDir: '/tmp/fake/.claude-gui/cu-runtime', grantsPath: '/tmp/fake/.claude-gui/cu-runtime/grants.json',
  legacyRegistration: false,
  driver: { path: '/opt/fake/cua-driver', source: 'override', version: '0.76.7', expectedVersion: '0.76.7', versionMismatch: false, invalidReason: null },
  permissions: { accessibility: true, screenRecording: true, hostApp: { bundleId: 'com.claudegui.desktop', executable: '/Applications/CC-GUI.app/Contents/MacOS/cc-gui', name: 'CC-GUI' } },
  sessionZero: false, runtimes: [], ...o,
});
const isOn = (loc) => loc.evaluate((el) => (el.matches('input') ? el.checked : (el.getAttribute('aria-checked') === 'true' || !!el.querySelector('input:checked'))));
async function confirmDialog(page, testid) {
  const box = page.getByTestId(testid);
  await expect(box, `应弹出确认框 ${testid}`).toBeVisible({ timeout: 10_000 });
  return box;
}
async function clickDialogConfirm(page) {
  const d = dialogLoc(page);
  await d.getByRole('button', { name: /^(确认|确定|开启|允许|继续)$/ }).first().click({ timeout: 8_000 });
}
async function newAccess(page, tag) {
  await resetMain();
  await enableMain();
  const ctx = seedWorkspace('ui' + tag + '-' + Math.random().toString(36).slice(2, 6));
  await openFreshSession(page, ctx);
  const sp = await waitSpawnForCwd(manifest().dataRoot, ctx.cwd);
  expect(sp, '前置:命令行启动记录').toBeTruthy();
  const mcp = parseMcpFromArgv(sp.argv);
  const aenv = mcp?.mcpServers?.['ccgui-cu-access']?.env || {};
  const access = startAccessServer({ HOME: manifest().home, ...aenv });
  await access.initialize();
  return { ctx, sp, aenv, access };
}
const pendingFirst = async () => waitFor(async () => { const r = await api('GET', '/computer-use/access/pending'); return r.body?.requests?.[0] || null; }, 10_000, 150);

test('U01 卡片驱动状态提示:缺失/无法使用/自备驱动版本不符的 testid 与文案', async ({ page }) => {
  let cur = baseStatus({ reason: 'CU_DRIVER_MISSING', driver: null });
  await page.route('**/api/computer-use/status', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cur) }));
  await openMcpPanel(page);
  await expect(page.getByTestId('cu-driver-missing')).toHaveText('未找到电脑操控驱动（cua-driver）。安装包已自带驱动；从源码运行时请执行 node scripts/fetch-cua-driver.mjs，或设置环境变量 CCGUI_CUA_DRIVER 指向驱动程序。');
  cur = baseStatus({ reason: 'CU_DRIVER_INVALID', driver: { path: '/x', source: 'override', version: null, expectedVersion: '0.76.7', versionMismatch: false, invalidReason: 'exec_failed' } });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-driver-invalid')).toHaveText('电脑操控驱动无法使用：exec_failed。请检查 CCGUI_CUA_DRIVER 指向的可执行文件。');
  cur = baseStatus({ driver: { path: '/x', source: 'override', version: '0.73.7', expectedVersion: '0.76.7', versionMismatch: true, invalidReason: null } });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-driver-version-warn')).toHaveText('正在使用自备驱动 0.73.7，与 CC-GUI 适配的 0.76.7 不同，部分功能可能不可用。');
});

test('U02 卡片权限缺失/Session 0/单实例锁文案与按钮', async ({ page }) => {
  let cur = baseStatus({ permissions: { accessibility: false, screenRecording: false, hostApp: { bundleId: 'com.claudegui.desktop', executable: '/Applications/CC-GUI.app/Contents/MacOS/cc-gui', name: 'CC-GUI' } } });
  await page.route('**/api/computer-use/status', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cur) }));
  await openMcpPanel(page);
  await expect(page.getByTestId('cu-permission-missing')).toHaveText('缺少系统授权：辅助功能、屏幕录制。请在「系统设置 → 隐私与安全性」中为「CC-GUI」开启，然后点「重新检测」。');
  await expect(page.getByTestId('cu-open-settings')).toHaveText('打开系统设置');
  await expect(page.getByTestId('cu-recheck')).toHaveText('重新检测');
  cur = baseStatus({ permissions: { accessibility: true, screenRecording: false, hostApp: { bundleId: 'com.apple.Terminal', executable: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', name: 'Terminal' } } });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-permission-missing')).toHaveText('缺少系统授权：屏幕录制。请在「系统设置 → 隐私与安全性」中为「Terminal」开启，然后点「重新检测」。');
  cur = baseStatus({ platform: 'win32', permissions: null, sessionZero: true });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-session-zero')).toHaveText('电脑操控需要在已登录的桌面会话中运行，当前后端运行在系统服务会话（Session 0）。');
  cur = baseStatus({ reason: 'CU_RUNTIME_LOCKED', runtimeLock: { pid: 42424, port: 6677, startedAt: '2026-12-18T00:00:00.000Z' } });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-runtime-error')).toContainText('42424');
  await expect(page.getByTestId('cu-runtime-error')).toHaveText('电脑操控运行时启动失败：被另一个 CC-GUI 实例（进程 42424）占用。');
});

test('U03 安装态:安装按钮、删除准备环境、第三方开关默认开并可关闭、启用说明与说明行、开关与删除每行前台', async ({ page }) => {
  await resetMain();
  await openMcpPanel(page);
  const third = page.getByTestId('cu-thirdparty-toggle');
  await expect(third, '应有第三方会话开关').toBeVisible({ timeout: 15_000 });
  expect(await isOn(third), '第三方开关默认开').toBe(true);
  await expect(page.getByText('第三方模型会话也加载电脑操控（每次请求约多 2.7 万 token）').first()).toBeVisible();
  await expect(page.getByRole('button', { name: '准备环境', exact: true }), '「准备环境」应删除').toHaveCount(0);
  const install = page.getByRole('button', { name: '安装', exact: true }).first();
  await expect(install, '应有安装按钮').toBeVisible();
  const wait = page.waitForResponse((r) => r.url().includes('/api/computer-use/enable') && r.request().method() === 'POST');
  await install.click();
  const resp = await wait;
  expect(resp.status()).toBe(200);
  expect(resp.request().postDataJSON()).toEqual({ enabled: true });
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByTestId('cu-enable-note')).toHaveText('已启用电脑操控：新开的会话立即生效，已打开的会话需重开后再使用。');
  await expect(page.getByTestId('cu-mode-note')).toHaveText('默认在后台操作，不移动你的鼠标；需要前台操控时在下方开启。');
  await expect(page.getByTestId('cu-grants')).toBeVisible();
  for (const id of ['cu-foreground-toggle', 'cu-clipboard-toggle', 'cu-browser-profile-toggle', 'cu-screen-scope-toggle']) await expect(page.getByTestId(id), `应有 ${id}`).toBeVisible();
  await expect(page.getByText('允许读写剪贴板').first()).toBeVisible();
  await expect(page.getByText('允许使用已登录的浏览器').first()).toBeVisible();
  await expect(page.getByTestId('cu-grant-foreground'), '不应再有每行前台开关').toHaveCount(0);
  const third2 = page.getByTestId('cu-thirdparty-toggle');
  await third2.click();
  expect(await waitFor(async () => (readJson(stateFile())?.thirdPartyLoad === false ? true : null), 6_000, 150), '关闭后 state.json thirdPartyLoad=false').toBe(true);
  await third2.click();
  expect(await waitFor(async () => (readJson(stateFile())?.thirdPartyLoad === true ? true : null), 6_000, 150), '重新打开后 thirdPartyLoad=true').toBe(true);
});

test('U04 前台/剪贴板/浏览器开关确认框文案与确认后的状态', async ({ page }) => {
  await resetMain();
  await enableMain();
  await openMcpPanel(page);
  const fg = page.getByTestId('cu-foreground-toggle');
  await fg.click();
  const fgBox = await confirmDialog(page, 'cu-foreground-confirm');
  await expect(fgBox).toContainText('开启后 60 分钟内，AI 可在所有已获准的应用里移动真实鼠标、切换前台窗口。');
  await clickDialogConfirm(page);
  await expect.poll(async () => (await api('GET', '/computer-use/grants')).body?.foreground?.granted, { timeout: 10_000 }).toBe(true);
  await expect.poll(async () => isOn(page.getByTestId('cu-foreground-toggle')), { timeout: 10_000 }).toBe(true);
  const fgText = await page.locator('body').innerText();
  expect(fgText).toMatch(/允许前台操控 · 还剩 (60|59) 分钟/);
  const cb = page.getByTestId('cu-clipboard-toggle');
  await cb.click();
  const cbBox = await confirmDialog(page, 'cu-clipboard-confirm');
  await expect(cbBox).toContainText('开启后，AI 可在所有会话里读取和改写剪贴板，剪贴板里可能有密码等敏感内容。');
  await clickDialogConfirm(page);
  await expect.poll(async () => (await api('GET', '/computer-use/grants')).body?.clipboard, { timeout: 10_000 }).toBe(true);
  const bp = page.getByTestId('cu-browser-profile-toggle');
  await bp.click();
  const bpBox = await confirmDialog(page, 'cu-browser-profile-confirm');
  await expect(bpBox).toContainText('开启后，AI 可接管你已登录的 Chrome、Edge 等浏览器，并带着其中的登录状态访问任意网站。');
  await clickDialogConfirm(page);
  await expect.poll(async () => (await api('GET', '/computer-use/grants')).body?.browserProfile, { timeout: 10_000 }).toBe(true);
});

test('U05 确认卡显示:标题、理由截断到 200 字加省略号、三种条目、拒绝按钮与返回文本', async ({ page }) => {
  const { access } = await newAccess(page, 'u05');
  try {
    const reason = '长'.repeat(210);
    const p = access.callTool('request_access', { apps: ['TextEdit'], clipboard: true, browserProfile: true, reason }, 60_000);
    const pend = await pendingFirst();
    expect(pend, '应出现未决申请').toBeTruthy();
    const card = page.getByTestId('cu-access-card');
    await expect(card, '对话区底部应弹确认卡').toBeVisible({ timeout: 15_000 });
    expect(await card.getAttribute('data-request-id')).toBe(pend.id);
    await expect(page.getByTestId('cu-access-title')).toHaveText('AI 请求操控以下内容');
    await expect(page.getByTestId('cu-access-reason')).toHaveText(`理由：${'长'.repeat(200)}…`);
    const items = page.getByTestId('cu-access-item');
    await expect(items).toHaveCount(3);
    expect((await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-kind')))).sort()).toEqual(['app', 'browserProfile', 'clipboard']);
    const txts = await items.allInnerTexts();
    const joined = txts.join('\n');
    expect(joined).toContain('TextEdit');
    expect(joined).toContain('com.apple.TextEdit');
    expect(joined).toContain('读写剪贴板');
    expect(joined).toContain('使用已登录的浏览器（会带上你的登录状态）');
    expect(await page.getByTestId('cu-access-item').evaluateAll((els) => els.some((e) => e.getAttribute('data-forbidden') === 'true'))).toBe(false);
    await expect(page.getByTestId('cu-access-session')).toHaveText('只这个会话');
    await expect(page.getByTestId('cu-access-always')).toHaveText('以后都允许');
    await page.getByTestId('cu-access-deny').click();
    await expect(card).toHaveCount(0, { timeout: 10_000 });
    const res = await p;
    const denyText = res.content?.[0]?.text || '';
    expect(denyText.startsWith('用户拒绝了：')).toBe(true);
    expect(denyText.endsWith('。')).toBe(true);
    expect(denyText).toContain('TextEdit');
    expect(denyText).toContain('读写剪贴板');
    expect(denyText).toContain('使用已登录的浏览器（会带上你的登录状态）');
    expect(res.content?.[0]?.text).toContain('不要再次申请这些项目');
    expect(res.structuredContent?.denied.map((d) => d.reason)).toEqual(['user', 'user', 'user']);
  } finally { access.close(); }
});

test('U06 混合禁止项:确认卡禁止项标记与文案、批准以后都允许、always 行与撤销', async ({ page }) => {
  const { access } = await newAccess(page, 'u06');
  try {
    const p = access.callTool('request_access', { apps: ['TextEdit', 'Terminal'], reason: '整理文档' }, 60_000);
    const pend = await pendingFirst();
    expect(pend).toBeTruthy();
    const card = page.getByTestId('cu-access-card');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('cu-access-reason')).toHaveText('理由：整理文档');
    const forb = page.locator('[data-testid="cu-access-item"][data-forbidden="true"]');
    await expect(forb).toHaveCount(1);
    await expect(forb).toHaveText(/^Terminal · 不可授权：.+$/);
    await page.getByTestId('cu-access-always').click();
    await expect(card).toHaveCount(0, { timeout: 10_000 });
    const res = await p;
    const lines = (res.content?.[0]?.text || '').split('\n');
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/^已获准：.*（范围：以后都允许）。/);
    expect(lines[1]).toMatch(/^Terminal 属于禁止操控的类别（[^）]+），无法申请。$/);
    await openMcpPanel(page);
    const row = page.locator('[data-testid="cu-grant-row"][data-scope="always"]').filter({ hasText: 'TextEdit' }).first();
    await expect(row, '授权列表应出现 always 行').toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText('com.apple.TextEdit');
    const g = (await api('GET', '/computer-use/grants')).body;
    expect(g.apps.map((a) => a.bundleId)).toContain('com.apple.TextEdit');
    await row.getByTestId('cu-grant-revoke').click();
    if (await dialogLoc(page).isVisible().catch(() => false)) await dialogLoc(page).getByRole('button', { name: /确认|撤销|确定/ }).first().click();
    await expect(row).toHaveCount(0, { timeout: 10_000 });
    expect((await api('GET', '/computer-use/grants')).body.apps.map((a) => a.bundleId)).not.toContain('com.apple.TextEdit');
  } finally { access.close(); }
});

test('U07 只这个会话授权显示为带 data-scope=session 的行与徽标,撤销调用会话授权接口', async ({ page }) => {
  const { access, sp } = await newAccess(page, 'u07');
  try {
    const p = access.callTool('request_access', { apps: ['TextEdit'], reason: '本会话使用' }, 60_000);
    await pendingFirst();
    await expect(page.getByTestId('cu-access-card')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('cu-access-session').click();
    await expect(page.getByTestId('cu-access-card')).toHaveCount(0, { timeout: 10_000 });
    const res = await p;
    expect(res.content?.[0]?.text).toBe('已获准：TextEdit（范围：只这个会话）。电脑操控运行时已按新授权重启，之前的 snapshot_id 与 element_token 已失效，请先重新读取窗口状态再操作。');
    const g = (await api('GET', '/computer-use/grants')).body;
    const sg = (g.sessionGrants || []).find((s) => s.sessionId === sp.sid);
    expect(sg, 'sessionGrants 应有本会话').toBeTruthy();
    await openMcpPanel(page);
    const row = page.locator('[data-testid="cu-grant-row"][data-scope="session"]').first();
    await expect(row, '应显示只这个会话行').toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText(`只这个会话 · ${sg.sessionTitle}`);
    await row.getByTestId('cu-grant-revoke').click();
    if (await dialogLoc(page).isVisible().catch(() => false)) await dialogLoc(page).getByRole('button', { name: /确认|撤销|确定/ }).first().click();
    await expect(row).toHaveCount(0, { timeout: 10_000 });
    const after = (await api('GET', '/computer-use/grants')).body;
    expect(((after.sessionGrants || []).find((s) => s.sessionId === sp.sid)?.items) || []).toEqual([]);
  } finally { access.close(); }
});

test('U08 刷新页面后按 /access/pending 恢复未决卡;卸载时卡片消失并按 cancelled 收尾', async ({ page }) => {
  const { access } = await newAccess(page, 'u08');
  try {
    const p = access.callTool('request_access', { apps: ['TextEdit'], reason: '刷新恢复' }, 60_000);
    const pend = await pendingFirst();
    expect(pend).toBeTruthy();
    await expect(page.getByTestId('cu-access-card')).toHaveAttribute('data-request-id', pend.id, { timeout: 15_000 });
    await reloadApp(page);
    await page.waitForTimeout(800);
    // 刷新后界面回到空白新会话占位,从左侧重新打开刚才新建的会话;未决卡应从 /access/pending 恢复。
    const row = page.locator('[data-cgui="session-row"]').filter({ hasText: 'R250 你好 开始会话' }).first();
    await expect(row, '刷新后侧栏应有刚新建的会话').toBeVisible({ timeout: 15_000 });
    await row.click();
    const card = page.getByTestId('cu-access-card');
    await expect(card, '刷新后应重新出现未决卡').toBeVisible({ timeout: 15_000 });
    expect(await card.getAttribute('data-request-id')).toBe(pend.id);
    const dis = await api('POST', '/computer-use/enable', { enabled: false });
    expect(dis.status).toBe(200);
    await expect(card, '卸载后未决卡应消失').toHaveCount(0, { timeout: 10_000 });
    const res = await p;
    expect(res.content?.[0]?.text).toBe('本次申请已取消。');
    expect(res.structuredContent?.denied?.[0]?.reason).toBe('cancelled');
    expect((await api('GET', '/computer-use/access/pending')).body).toEqual({ requests: [] });
  } finally { access.close(); }
});

test('U09 前台开关按 expiresAt 显示「还剩 N 分钟」,关闭/无授权时恢复为未开启', async ({ page }) => {
  const future = new Date(Date.now() + 3 * 60_000 + 5_000).toISOString();
  let grants = { screenScope: false, clipboard: false, browserProfile: false, foreground: { granted: true, expiresAt: future }, apps: [], sessionGrants: [], grantsPath: '/tmp/fake/.claude-gui/cu-runtime/grants.json' };
  await page.route('**/api/computer-use/status', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(baseStatus({ enabled: true })) }));
  await page.route('**/api/computer-use/grants', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(grants) }));
  await openMcpPanel(page);
  await expect(page.locator('body')).toContainText(/允许前台操控 · 还剩 (3|2) 分钟/);
  expect(await isOn(page.getByTestId('cu-foreground-toggle'))).toBe(true);
  grants = { ...grants, foreground: { granted: false, expiresAt: null } };
  await reloadApp(page); await openMcpPanel(page);
  await expect(page.getByText('允许前台操控', { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  expect(await isOn(page.getByTestId('cu-foreground-toggle'))).toBe(false);
});
