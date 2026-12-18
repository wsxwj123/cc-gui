// 要开页面的用例:行为清单 1、2、6、7(页面部分)、8、9、10、11、12、13、14。条目编号写在用例名里。
import path from 'node:path';
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import {
  HOME, P_NAME, api, sleep, uniq, readJson, waitFor, cli, mkWs, stdioSrv, setDisabled, disabledOf, addLocalServer,
  editClaudeJson, fakeHistory, statusOf, put,
} from './helpers/lib.mjs';
import { approveMcpServers } from '../pretrust.mjs';
import { boot, openPanel, openToolsTab, openSessionBySearch, cardOf, toggleOf, waitPluginCard, openEditAndViewTools, bodyText, NO_WS_HINT } from './helpers/ui.mjs';

const h = { home: HOME, claudeJson: path.join(HOME, '.claude.json'), work: path.join(HOME, 'work'), configDir: null };
const BADGE = '在这个工作区已停用';
const ALL_BADGE = '已在所有工作区停用';
const guiTable = () => readJson(path.join(HOME, '.claude', 'gui', 'disabled-mcp.json')) || {};
const topServers = () => (readJson(h.claudeJson) || {}).mcpServers || {};
const mark = (t) => `R230${t}${uniq()}`.replace(/[^A-Za-z0-9]/g, '');
const putResp = (page) => page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/mcp-workspace'), { timeout: 60_000 });
const expectDisabledList = (ws, name, want, msg) => expect.poll(() => disabledOf(h.claudeJson, ws).includes(name), { timeout: 25_000, message: msg }).toBe(want);

test('行为1 在面板关掉服务器的开关:本工作区停用、其他工作区不受影响、界面停用表不变、命令行配置里仍有它', async ({ page }) => {
  const ws = mkWs(h, 'jia'), wsB = mkWs(h, 'yi');
  const m = mark('A');
  const A = await api.runTurn(ws, `${m} 会话A`);
  await openPanel(page, m);
  const tg = toggleOf(page, 's01');
  await expect(tg, '开着时 aria-checked 应为 true').toHaveAttribute('aria-checked', 'true');
  await expect(tg).toHaveAttribute('title', '在这个工作区停用(配置保留;终端里在这个工作区看到的也是停用)');
  const resp = putResp(page);
  await tg.click();
  await resp;
  await expect(tg).toHaveAttribute('aria-checked', 'false');
  await expect(tg).toHaveAttribute('title', '在这个工作区启用');
  await expect(cardOf(page, 's01'), '卡片应显示徽章').toContainText(BADGE);
  await expect.poll(async () => { const r = await api.getWs(ws, A); return r.body && r.body.live === true && r.body.disabled.includes('s01') && statusOf(r, 's01'); }, { timeout: 3000, message: '3 秒内带 A 查:live、disabled 含 s01、状态为 disabled' }).toBe('disabled');
  const B = await api.runTurn(ws, '甲里新开的会话B');
  expect(statusOf(await api.getWs(ws, B), 's01'), '甲新会话 B 里 s01 应为 disabled').toBe('disabled');
  const C = await api.runTurn(wsB, '乙里新开的会话C');
  expect(statusOf(await api.getWs(wsB, C), 's01'), '乙的会话 C 里 s01 应为 connected').toBe('connected');
  expect(Object.keys(guiTable()), '界面停用表里不应有 s01').not.toContain('s01');
  expect(Object.keys(topServers()), '命令行配置顶层 mcpServers 仍应有 s01').toContain('s01');
  expect(cli(['mcp', 'get', 's01'], { cwd: wsB, h }).code, '在乙目录 claude mcp get s01 退出码应为 0').toBe(0);
});

test('行为2 在面板重新打开开关:徽章消失、5 秒内 A 里恢复 connected、新会话 D 里也是 connected', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('A');
  const A = await api.runTurn(ws, `${m} 会话A`);
  const pre = await api.putWs({ cwd: ws, sessionId: A, name: 's02', enabled: false });
  expect(pre.status, `先决条件:接口停用 s02 应 200:${pre.text}`).toBe(200);
  await openPanel(page, m);
  const tg = toggleOf(page, 's02');
  await expect(tg, '先决条件:开关应为关').toHaveAttribute('aria-checked', 'false');
  const resp = putResp(page);
  await tg.click();
  await resp;
  await expect(tg).toHaveAttribute('aria-checked', 'true');
  await expect(cardOf(page, 's02'), '徽章应消失').not.toContainText(BADGE);
  await expect.poll(async () => { const r = await api.getWs(ws, A); return statusOf(r, 's02') === 'connected' && !r.body.disabled.includes('s02'); }, { timeout: 5000, message: '5 秒内带 A 查:s02 为 connected 且 disabled 不含 s02' }).toBe(true);
  const D = await api.runTurn(ws, '甲里新开的会话D');
  expect(statusOf(await api.getWs(ws, D), 's02'), '新会话 D 里 s02 应为 connected').toBe('connected');
});

test('行为6 终端里(直接改命令行配置)停用的服务器,没有运行中会话时接口与页面都看得到', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  setDisabled(h.claudeJson, ws, ['s06']);
  const r = await api.getWs(ws);
  expect(r.status).toBe(200);
  expect(r.body.disabled, 'disabled 应含 s06').toContain('s06');
  expect(r.body.live, '没有运行中会话,live 应为 false').toBe(false);
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  await expect(toggleOf(page, 's06')).toHaveAttribute('aria-checked', 'false');
  await expect(cardOf(page, 's06')).toContainText(BADGE);
});

const PLUG_FAIL = '停用失败:插件带的服务器要在这个工作区有运行中的会话时才能停用或启用;先在这个工作区发一条消息再试';

test('行为7b 插件带的服务器:没有运行中会话的工作区关开关,开关回到开启并显示失败原因;同样的请求经接口为 409 NEEDS_SESSION', async ({ page }) => {
  const ws = mkWs(h, 'bing');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  const card = await waitPluginCard(page);
  expect(await card.count(), '插件带的服务器卡片应出现在面板上').toBe(1);
  const tg = card.getByTestId('mcp-ws-toggle');
  await expect(tg).toHaveAttribute('aria-checked', 'true');
  await tg.click();
  await expect(page.getByTestId('mcp-toggle-error').filter({ hasText: PLUG_FAIL })).toBeVisible({ timeout: 20_000 });
  await expect(tg, '开关应回到 aria-checked=true').toHaveAttribute('aria-checked', 'true');
  const r = await api.putWs({ cwd: ws, name: P_NAME, enabled: false });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('NEEDS_SESSION');
  expect(r.body.error).toBe('插件带的服务器要在这个工作区有运行中的会话时才能停用或启用;先在这个工作区发一条消息再试');
});

test('行为8 工作区 .mcp.json 与 local 范围的服务器单独成卡(带「项目」「本地」小标),各有开关,关与开都落进命令行配置', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  put(path.join(ws, '.mcp.json'), { mcpServers: { q08: stdioSrv('q08') } });
  approveMcpServers(ws, ['q08']); // r249b:.mcp.json 里的服务器要批准才能启用(登记到工作区根的 .claude/settings.local.json)
  addLocalServer(h.claudeJson, ws, 'l08', stdioSrv('l08'));
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  for (const [name, tag] of [['q08', '项目'], ['l08', '本地']]) {
    const card = cardOf(page, name);
    await expect(card, `${name} 应有一张卡片`).toHaveCount(1, { timeout: 20_000 });
    await expect(card, `${name} 的小标应为「${tag}」`).toContainText(tag);
    const tg = card.getByTestId('mcp-ws-toggle');
    await tg.click();
    await expect(tg).toHaveAttribute('aria-checked', 'false', { timeout: 25_000 });
    await expect(card).toContainText(BADGE);
    await expectDisabledList(ws, name, true, `${name} 关掉后,命令行配置里甲的停用名单应含它`);
    await tg.click();
    await expect(tg).toHaveAttribute('aria-checked', 'true', { timeout: 25_000 });
    await expectDisabledList(ws, name, false, `${name} 再打开后,名单不应含它`);
  }
});

async function stopAllWorkspaces(page, name) {
  const card = cardOf(page, name);
  await card.getByTestId('mcp-more').click();
  await page.getByText('在所有工作区停用', { exact: true }).first().click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText(new RegExp(`在所有工作区停用「${name}」[?？]`));
  await expect(dlg).toContainText('会把它从命令行配置里移除(配置存进界面停用表),所有工作区与终端都不再加载;之后可在这里一键恢复。');
  await expect(dlg.getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await dlg.getByRole('button', { name: '停用', exact: true }).click();
}

test('行为9a 在所有工作区停用再恢复:卡片状态切换、界面停用表与命令行配置同步、claude mcp get 退出码随之变化', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  await stopAllWorkspaces(page, 's09u');
  const card = cardOf(page, 's09u');
  await expect(card).toContainText(ALL_BADGE, { timeout: 25_000 });
  await expect(card.getByTestId('mcp-restore')).toBeVisible();
  await expect(card.getByTestId('mcp-restore')).toContainText('恢复');
  await expect(card.getByTestId('mcp-ws-toggle'), '已停用的卡片没有工作区开关').toHaveCount(0);
  expect(Object.keys(guiTable()), '界面停用表里应有 s09u').toContain('s09u');
  expect(Object.keys(topServers()), '命令行配置顶层 mcpServers 里不应有 s09u').not.toContain('s09u');
  expect(cli(['mcp', 'get', 's09u'], { cwd: ws, h }).code, 'claude mcp get s09u 退出码应非 0').not.toBe(0);
  await card.getByTestId('mcp-restore').click();
  await expect(cardOf(page, 's09u').getByTestId('mcp-ws-toggle'), '恢复后卡片应回到有工作区开关').toBeVisible({ timeout: 25_000 });
  expect(Object.keys(guiTable()), '界面停用表里不应再有 s09u').not.toContain('s09u');
  expect(cli(['mcp', 'get', 's09u'], { cwd: ws, h }).code, 'claude mcp get s09u 退出码应为 0').toBe(0);
});

test('行为9b 后端启动前就写在界面停用表里的旧条目 v09:显示「已在所有工作区停用」与「恢复」,恢复后 claude mcp get 退出码 0', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  const card = cardOf(page, 'v09');
  await expect(card).toContainText(ALL_BADGE, { timeout: 25_000 });
  await expect(card.getByTestId('mcp-restore')).toBeVisible();
  await card.getByTestId('mcp-restore').click();
  await expect(cardOf(page, 'v09').getByTestId('mcp-ws-toggle')).toBeVisible({ timeout: 25_000 });
  expect(cli(['mcp', 'get', 'v09'], { cwd: ws, h }).code, 'claude mcp get v09 退出码应为 0').toBe(0);
});

test('行为10 首页没有选中工作区:开关全部置灰并提示,「在所有工作区停用」仍可用', async ({ page }) => {
  await boot(page);
  await openToolsTab(page, 'MCP 服务器');
  await expect(page.getByText(NO_WS_HINT, { exact: true }).first(), '列表上方应显示提示').toBeVisible({ timeout: 20_000 });
  const toggles = page.getByTestId('mcp-ws-toggle');
  await expect(toggles.first()).toBeVisible({ timeout: 20_000 });
  const info = await toggles.evaluateAll((els) => els.map((e) => ({ disabled: e.hasAttribute('disabled'), title: e.getAttribute('title') })));
  expect(info.length, '应至少有一个工作区开关').toBeGreaterThan(0);
  expect(info.filter((i) => !i.disabled || i.title !== NO_WS_HINT), '每个开关都应带 disabled 且 title 为提示文字').toEqual([]);
  await stopAllWorkspaces(page, 's10u');
  await expect(cardOf(page, 's10u')).toContainText(ALL_BADGE, { timeout: 25_000 });
});

test('行为11 页面打开后服务器被终端删掉:关开关失败,开关回到开启并提示命令行配置里没有它;接口为 404 MCP_NOT_FOUND', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  await expect(toggleOf(page, 's11')).toHaveAttribute('aria-checked', 'true');
  expect(cli(['mcp', 'remove', 's11', '-s', 'user'], { cwd: ws, h }).code, '先决条件:真命令行删除 s11 应成功').toBe(0);
  const tg = toggleOf(page, 's11');
  await tg.click();
  const MSG = '这个工作区的命令行配置里没有这个 MCP 服务器;账号连接器带的服务器要在这个工作区有空闲的运行中会话时才能停用或启用';
  await expect(page.getByTestId('mcp-toggle-error').filter({ hasText: `停用失败:${MSG}` })).toBeVisible({ timeout: 25_000 });
  await expect(tg).toHaveAttribute('aria-checked', 'true');
  const r = await api.putWs({ cwd: ws, name: 's11', enabled: false });
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('MCP_NOT_FOUND');
  expect(r.body.error).toBe(MSG);
});

test('行为12a 失败之后页面在失败回应到达后又请求一次 /api/mcp-workspace,开关与重读结果一致', async ({ page }) => {
  const ws = mkWs(h, 'bing');
  setDisabled(h.claudeJson, ws, ['s12']);
  const m = mark('H'); fakeHistory(h, ws, m);
  const events = [];
  page.on('request', (q) => { if (q.method() === 'GET' && q.url().includes('/api/mcp-workspace')) events.push({ k: 'get', t: Date.now() }); });
  page.on('response', (r) => { if (r.request().method() === 'PUT' && r.url().includes('/api/mcp-workspace')) events.push({ k: 'put', t: Date.now(), status: r.status() }); });
  await openPanel(page, m);
  const card = await waitPluginCard(page);
  await card.getByTestId('mcp-ws-toggle').click();
  await expect(page.getByTestId('mcp-toggle-error').filter({ hasText: PLUG_FAIL })).toBeVisible({ timeout: 20_000 });
  const put = events.find((e) => e.k === 'put');
  expect(put && put.status, '失败的那次 PUT 应回 409').toBe(409);
  await expect.poll(() => events.some((e) => e.k === 'get' && e.t >= put.t), { timeout: 10_000, message: '失败回应到达之后应又有一次 GET /api/mcp-workspace' }).toBe(true);
  const r = await api.getWs(ws);
  for (const name of ['s12', 's02']) {
    await expect(toggleOf(page, name), `${name} 的开关应与重读的 disabled 一致`).toHaveAttribute('aria-checked', String(!r.body.disabled.includes(name)));
  }
  await expect(card.getByTestId('mcp-ws-toggle')).toHaveAttribute('aria-checked', 'true');
});

test('行为12b 请求期间切换工作区:迟到的失败回应被丢弃,不显示「停用失败」,乙的开关与它的 disabled 一致', async ({ page }) => {
  const wsC = mkWs(h, 'bing'), wsB = mkWs(h, 'yi');
  setDisabled(h.claudeJson, wsB, ['s12']);
  const mC = mark('H'), mB = mark('H'); fakeHistory(h, wsC, mC); fakeHistory(h, wsB, mB);
  // 主会话修订(锁定前):把「推迟 4 秒」改成「切换完成后才放行」,避免切换慢于 4 秒时回应先到、用例侥幸通过。
  let openGate; const gate = new Promise((r) => { openGate = r; });
  let putSeen = false;
  await page.route('**/api/mcp-workspace**', async (route) => {
    if (route.request().method() === 'PUT') { putSeen = true; await gate; }
    await route.continue();
  });
  await openPanel(page, mC);
  const card = await waitPluginCard(page);
  const late = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/mcp-workspace'), { timeout: 60_000 });
  await card.getByTestId('mcp-ws-toggle').click();
  await expect.poll(() => putSeen, { timeout: 10_000, message: '先决条件:停用请求应已发出' }).toBe(true);
  await openSessionBySearch(page, mB);
  openGate();
  expect((await late).status(), '先决条件:被推迟的这次停用应失败(409)').toBe(409);
  await sleep(2500);
  const body = await bodyText(page);
  expect(body, '页面上不应有「停用失败」').not.toContain('停用失败');
  expect(body, '页面上不应有「启用失败」').not.toContain('启用失败');
  const r = await api.getWs(wsB);
  expect(r.body.disabled, '先决条件:乙的 disabled 含 s12').toContain('s12');
  for (const name of ['s12', 's02']) {
    await expect(toggleOf(page, name), `乙的 ${name} 开关应与 disabled 一致`).toHaveAttribute('aria-checked', String(!r.body.disabled.includes(name)));
  }
});

test('行为13a 名字含点的 stdio 服务器:没有运行中会话也能「查看工具」,列出夹具声明的工具名', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  await openEditAndViewTools(page, 's.dot');
  await expect.poll(async () => (await bodyText(page)).includes('tool_sdot'), { timeout: 40_000, message: '工具区应列出夹具声明的工具 tool_sdot' }).toBe(true);
  const r = await api.getTools('s.dot', { cwd: ws });
  expect(r.status).toBe(200);
  expect(r.body.status).toBe('connected');
  expect((r.body.tools || []).map((t) => t.name)).toContain('tool_sdot');
});

test('行为13b 名字含点的 stdio 服务器:关开关成功,命令行配置里甲的停用名单含 s.dot', async ({ page }) => {
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  const tg = toggleOf(page, 's.dot');
  await tg.click();
  await expect(tg).toHaveAttribute('aria-checked', 'false', { timeout: 25_000 });
  await expectDisabledList(ws, 's.dot', true, '命令行配置里甲的停用名单应含 s.dot');
});

test('行为14 名字含点的 http 服务器:「查看工具」显示说明原因的文字;接口为 409 MCP_NAME_UNSUPPORTED', async ({ page }) => {
  const MSG = '这个服务器的名字含命令行放行名单不接受的字符(只允许字母、数字、连字符、下划线),它是 http / sse 服务器,无法单独拉起;在这个工作区发一条消息后再查看';
  const ws = mkWs(h, 'jia');
  const m = mark('H'); fakeHistory(h, ws, m);
  await openPanel(page, m);
  await openEditAndViewTools(page, 'h.dot');
  await expect.poll(async () => (await bodyText(page)).includes(MSG), { timeout: 30_000, message: '工具区应显示说明原因的文字' }).toBe(true);
  const r = await api.getTools('h.dot', { cwd: ws });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('MCP_NAME_UNSUPPORTED');
  expect(r.body.error).toBe(MSG);
});

void fs; void waitFor; void editClaudeJson;
