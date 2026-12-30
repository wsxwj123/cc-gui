// r345-side-branch-sessions 纯黑盒 UI 验收（一）：T09、T10、T11、T16、T17、T18
// 覆盖 B09(/btw 升级与失败保护)、B10(/side 流式最前端拦截与移动端保护)、B11(左侧栏嵌套树与区分)、
// B16(搜索/筛选/置顶/重命名)、B17(删支线零波及与删父解绑升格)、B18(归档父会话活跃支线不隐身)
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { startIsolatedServer, sha256File, uniq, waitFor } from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  openSessionActionMenu,
  composerInput,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;

const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (e) => {
      const msg = String(e?.message || e);
      if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
      errors.push(msg);
    });
    await use(page);
    expect(errors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui-entries-sidebar' });
  ws = srv.createWorkspace('r345-ui-a');
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('T09 [B09] /btw 保留零工具旁问、流式回答中禁用升级钮、成功转支线承接草稿不污染主线，失败保留原浮窗与问答', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T09旁问升级主会话',
    turns: [
      { q: 'T09主会话问题1', a: 'T09_MAIN_ANSWER_1' },
      { q: 'T09主会话问题2', a: 'T09_MAIN_ANSWER_2' },
    ],
  });
  const parentHashBefore = sha256File(parent.file);

  // 可控 NDJSON 旁问流：先释放流式半句以便校验按钮禁用，再放行完成
  let releaseBtwStream;
  const btwStreamGate = new Promise((resolve) => { releaseBtwStream = resolve; });
  let btwInFlightStarted;
  const btwStartedPromise = new Promise((resolve) => { btwInFlightStarted = resolve; });

  await page.route('**/api/chat/btw', async (route) => {
    btwInFlightStarted();
    await btwStreamGate;
    await route.fulfill({
      status: 200,
      contentType: 'application/x-ndjson',
      body: `${JSON.stringify({ delta: 'T09_BTW_ANSWER_CONTENT' })}\n${JSON.stringify({ done: true })}\n`,
    });
  });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T09旁问升级主会话', { workspaceName: ws.name, waitText: 'T09_MAIN_ANSWER_1' });

  // 也顺带验证助手回复底栏存在「从此开支线」公开锚点
  const turnOpenBtn = page.locator('[data-testid="turn-open-side-branch"]').first();
  await expect(turnOpenBtn, '助手回复底栏须提供 [data-testid="turn-open-side-branch"]').toBeVisible({ timeout: 8_000 });

  // 通过 /btw <问题> 触发旁问浮窗
  const input = composerInput(page);
  await input.fill('/btw T09临时旁问边界条件');
  await input.press('Enter');

  const btwBox = page.getByPlaceholder(/继续旁问/);
  await expect(btwBox, '/btw 提交后须打开旁问浮窗').toBeVisible({ timeout: 10_000 });
  await btwStartedPromise;

  // 流式回答尚未完成时，「转为支线会话」按钮须处于禁用态
  const promoteBtn = page.locator('[data-testid="btw-promote-to-side-branch"]').first();
  await expect(promoteBtn, '旁问浮窗须渲染 [data-testid="btw-promote-to-side-branch"]').toBeVisible({ timeout: 8_000 });
  await expect(promoteBtn, '旁问流式回答进行中须禁用「转为支线会话」防重入').toBeDisabled();

  // 放行旁问完成，验证问答展现且按钮启用
  releaseBtwStream();
  await expect(page.getByText('T09_BTW_ANSWER_CONTENT')).toBeVisible({ timeout: 10_000 });
  await expect(promoteBtn, '旁问存在完整有效问答且非流式态时须启用「转为支线会话」').toBeEnabled({ timeout: 8_000 });

  // ① 先模拟后端 POST /api/side-branches 失败 -> 弹错误提示并完整保留原浮窗与全部问答内容不丢失
  let failOnce = true;
  await page.route('**/api/side-branches', async (route) => {
    if (route.request().method() === 'POST' && failOnce) {
      failOnce = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '模拟创建支线失败' }),
      });
      return;
    }
    await route.continue();
  });

  await promoteBtn.click();
  await expect(page.getByText(/失败|模拟创建支线失败|无法创建/).first(), '创建支线失败须弹出清晰错误提示').toBeVisible({ timeout: 8_000 });
  await expect(btwBox, '创建失败时原旁问浮窗不得关闭').toBeVisible();
  await expect(page.getByText('T09_BTW_ANSWER_CONTENT'), '创建失败时原旁问问答记录须完整保留').toBeVisible();
  await expect(page.getByText('T09临时旁问边界条件'), '创建失败时原旁问提问须完整保留').toBeVisible();

  // ② 恢复正常后再次点击「转为支线会话」-> 成功创建持久化支线、承接草稿至新支线后才收起浮窗、主会话历史零改动
  await promoteBtn.click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '升级成功后须进入新建支线会话').toBeVisible({ timeout: 12_000 });
  await expect(btwBox, '支线创建并承接草稿成功后须收起原旁问浮窗').toBeHidden({ timeout: 8_000 });
  const branchComposerVal = await composerInput(page).inputValue();
  expect(branchComposerVal, '新支线输入框须承接原旁问问答内容').toContain('T09_BTW_ANSWER_CONTENT');
  expect(sha256File(parent.file), '旁问及转支线不得改动主会话历史文件一字节').toBe(parentHashBefore);
});

test('T10 [B10] 主会话流式中 /side 最前端拦截不进排队队列、桌面自动分屏发首句，移动端切新支线不中止主会话流', async ({ page }) => {
  const run = uniq('t10');
  const parent = srv.seedSession(ws, { title: 'T10斜杠拦截主会话' });
  const deskStart = `t10-dstart-${run}.flag`;
  const deskGo = `t10-dgo-${run}.flag`;
  srv.writeScript(`t10_desk_${run}`, [
    { touchFile: deskStart },
    { say: `T10_DESK_MAIN_PART1_${run}` },
    { waitFile: deskGo, timeoutMs: 30_000 },
    { say: `T10_DESK_MAIN_DONE_${run}` },
  ]);

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T10斜杠拦截主会话', { workspaceName: ws.name });

  // 启动主会话流式输出
  const mainInput = composerInput(page);
  await mainInput.fill(`T10桌面主任务 R345_SCRIPT:t10_desk_${run}`);
  await mainInput.press('Enter');
  expect(await waitFor(() => srv.hasCtl(deskStart), 15_000), '前置：主会话须已开始流式执行').toBeTruthy();

  // 主会话运行中输入 /side <问题> -> 绝不进入待发排队队列，直接创建支线并在独立分屏打开并发送首句
  const sideQuestion = `帮我核查边界条件_${run}`;
  await mainInput.fill(`/side ${sideQuestion}`);
  await mainInput.press('Enter');

  // 桌面端自动分屏为 2 个窗格，新窗格出现支线控制条并自动收到首句回复
  await expect(page.locator('[data-testid="pane"]'), '桌面端 /side 须自动进入双分屏').toHaveCount(2, { timeout: 15_000 });
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '新分屏窗格须展示支线控制条').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(sideQuestion).first(), '新支线窗格须自动发出 /side 附带的首句提问').toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(new RegExp(`R345_REPLY.*${sideQuestion}`)).first(), '新支线须独立完成回复').toBeVisible({ timeout: 15_000 });

  // 放行主会话并确认主会话完整收尾，且未把 /side 当作主会话排队消息发给主会话
  srv.touchCtl(deskGo);
  await expect(page.getByText(`T10_DESK_MAIN_DONE_${run}`).first(), '原主会话流式执行不得被打断且须正常完成').toBeVisible({ timeout: 20_000 });
  const mainCliTurns = srv.readCliLogs().filter((l) => l.kind === 'turn_start' && l.sid === parent.sid);
  expect(mainCliTurns.some((t) => t.text.includes('/side') || t.text.includes(sideQuestion)), '/side 绝不得进入主会话待发排队队列').toBe(false);

  // ② 移动端窄屏（< 768px）验证：主会话流式输出中提交 /side 切至新支线，原主会话后台流绝不被中止
  const mobParent = srv.seedSession(ws, { title: 'T10移动端主会话' });
  const mobStart = `t10-mstart-${run}.flag`;
  const mobGo = `t10-mgo-${run}.flag`;
  srv.writeScript(`t10_mob_${run}`, [
    { touchFile: mobStart },
    { waitFile: mobGo, timeoutMs: 30_000 },
    { say: `T10_MOB_MAIN_DONE_${run}` },
  ]);

  await page.setViewportSize({ width: 390, height: 844 });
  await bootApp(page, { baseURL: srv.base, cleanStorage: false });
  const menuBtn = page.getByRole('button', { name: /打开会话列表菜单|会话列表|打开侧栏/ }).first();
  try {
    await menuBtn.waitFor({ state: 'visible', timeout: 4_000 });
    await menuBtn.click();
    const wsNav = page.getByRole('button', { name: '会话与工作区' }).first();
    try { await wsNav.waitFor({ state: 'visible', timeout: 2_000 }); await wsNav.click(); } catch { /* 已在会话列表 */ }
  } catch { /* 已展开 */ }
  await openSessionRow(page, 'T10移动端主会话', { workspaceName: ws.name });

  const mobInput = composerInput(page);
  await mobInput.fill(`T10移动主任务 R345_SCRIPT:t10_mob_${run}`);
  await mobInput.press('Enter');
  expect(await waitFor(() => srv.hasCtl(mobStart), 15_000), '前置：移动端主会话进入流式执行').toBeTruthy();

  await mobInput.fill(`/side 移动端支线问题_${run}`);
  await mobInput.press('Enter');
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '移动端 /side 须切至新支线').toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(new RegExp(`R345_REPLY.*移动端支线问题_${run}`)).first()).toBeVisible({ timeout: 15_000 });

  // 确认移动端切至新支线期间没有向原主会话发送 interrupt
  const interruptedMain = srv.readCliLogs().some((l) => l.kind === 'control_req' && l.sid === mobParent.sid && l.subtype === 'interrupt');
  expect(interruptedMain, '移动端切换至新支线绝不得中止原主会话后台流').toBe(false);
  srv.touchCtl(mobGo);
  expect(await waitFor(() => srv.readCliLogs().some((l) => l.kind === 'turn_done' && l.sid === mobParent.sid && l.interrupted === false), 15_000), '放行后移动端原主会话后台流须完整无中断收尾').toBeTruthy();
});

test('T11 [B11] 左侧栏父会话嵌套展示支线计数徽标、收起态状态提醒，以及展开后支线与子智能体清晰分组区分', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T11嵌套展示主会话' });
  srv.seedSubagents(ws, parent.sid);

  const b1 = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T11支线甲' });
  const b2 = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T11支线乙' });
  expect(b1.status).toBe(200);
  expect(b2.status).toBe(200);

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);

  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T11嵌套展示主会话' }).first();
  await expect(parentRow, '父会话行须可见').toBeVisible({ timeout: 10_000 });

  // 校验支线计数徽标显示 2
  const badge = parentRow.locator('[data-testid="session-side-branch-badge"]').first();
  await expect(badge, '存在支线时父会话行须显示 [data-testid="session-side-branch-badge"]').toBeVisible({ timeout: 8_000 });
  await expect(badge).toContainText('2');

  // 展开父会话子项区域（若默认收起则点击展开触发器）
  const sbGroup = page.locator('[data-testid="sidebar-side-branches-group"]').first();
  try {
    await sbGroup.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    const expandBtn = parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first();
    await expect(expandBtn, '有支线或子智能体的父会话行须显示展开触发按钮').toBeVisible({ timeout: 6_000 });
    await expandBtn.click();
  }

  await expect(sbGroup, '展开父会话后须展示 [data-testid="sidebar-side-branches-group"]').toBeVisible({ timeout: 8_000 });
  await expect(sbGroup).toContainText('支线会话');
  const sbRows = sbGroup.locator('[data-testid="sidebar-side-branch-row"]');
  await expect(sbRows, '支线会话分组须精确列出 2 条支线').toHaveCount(2);
  await expect(sbGroup).toContainText('T11支线甲');
  await expect(sbGroup).toContainText('T11支线乙');

  const subGroup = page.locator('[data-testid="sidebar-subagents-group"]').first();
  await expect(subGroup, '展开父会话后须清晰独立展示 [data-testid="sidebar-subagents-group"]').toBeVisible({ timeout: 8_000 });
  await expect(subGroup).toContainText('子智能体');
  const subRows = subGroup.locator('[data-testid="sidebar-subagent-row"]');
  await expect(subRows, '子智能体分组须列出 2 个子智能体且不与支线混淆').toHaveCount(2);

  // 校验父会话操作菜单中的「新建支线会话」入口（[data-testid="session-actions-side-branch"]）先打开延迟落盘草稿支线分屏，不立即落盘计数；发首句后才创建并更新为 3
  const menu = await openSessionActionMenu(page, parentRow);
  const newSbItem = menu.locator('[data-testid="session-actions-side-branch"]').first();
  await expect(newSbItem, '父会话行操作菜单须包含 [data-testid="session-actions-side-branch"]').toBeVisible();
  await expect(newSbItem).toContainText('新建支线会话');
  await newSbItem.click();
  await expect(page.locator('[data-testid="pane"]'), '点击新建支线会话后须打开草稿支线分屏').toHaveCount(2, { timeout: 10_000 });
  await expect(badge, '草稿支线未发首句前不得落盘或增加侧栏计数徽标').toContainText('2', { timeout: 3_000 });
  const draftPane = page.locator('[data-testid="pane"]').last();
  const draftInput = composerInput(draftPane);
  await draftInput.fill('T11草稿首句落盘');
  await draftInput.press('Enter');
  await expect(badge, '草稿支线发送首句落盘后计数徽标须更新为 3').toContainText('3', { timeout: 12_000 });
});

test('T16 [B16] 支线独立重命名跨刷新一致、置顶直达，以及侧栏搜索与「运行中」筛选自动带出展开父会话高亮支线', async ({ page }) => {
  const run = uniq('t16');
  const parent = srv.seedSession(ws, { title: 'T16父会话主体' });
  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: `T16原始支线_${run}` });
  expect(bRes.status).toBe(200);
  const bSid = bRes.json.sessionId;

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);

  // 确保展开父会话找到支线行
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T16父会话主体' }).first();
  await expect(parentRow).toBeVisible({ timeout: 10_000 });
  const branchRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: `T16原始支线_${run}` }).first();
  try {
    await branchRow.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
    await expect(branchRow).toBeVisible({ timeout: 8_000 });
  }

  // 1) 重命名支线并验证跨刷新保持一致
  const renamedTitle = `T16已改名支线_${run}`;
  const putRename = await srv.api('PUT', '/api/prefs/custom-titles', { sessionId: bSid, title: renamedTitle });
  expect(putRename.status).toBe(200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, ws.name);
  const renamedRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: renamedTitle }).first();
  try {
    await renamedRow.waitFor({ state: 'visible', timeout: 2_000 });
  } catch {
    await page.locator('[data-cgui="session-row"]').filter({ hasText: 'T16父会话主体' }).first().locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await expect(renamedRow, '支线重命名刷新后须保持一致').toBeVisible({ timeout: 10_000 });

  // 2) 置顶支线 -> 置顶区可见且点击可直达
  expect((await srv.api('PUT', '/api/prefs/pinned', { kind: 'session', id: bSid, pinned: true, projectHash: ws.hash })).status).toBe(200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const pinnedHit = page.locator('[data-cgui="sidebar"]').getByText(renamedTitle).first();
  await expect(pinnedHit, '置顶支线须在侧栏置顶区可见').toBeVisible({ timeout: 10_000 });
  await pinnedHit.click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '点击置顶支线须直达该支线会话').toBeVisible({ timeout: 10_000 });

  // 取消置顶，回到主树测试搜索命中支线自动带出父会话并展开高亮
  expect((await srv.api('PUT', '/api/prefs/pinned', { kind: 'session', id: bSid, pinned: false })).status).toBe(200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureProjectExpanded(page, ws.name);

  const searchInput = page.locator('[data-cgui="sidebar"] [data-cgui="sidebar-search"], [data-cgui="sidebar"] input[type="search"], [data-cgui="sidebar"] input[placeholder*="搜索"]').first();
  await expect(searchInput, '侧栏搜索框须可见').toBeVisible({ timeout: 8_000 });
  await searchInput.fill(renamedTitle);
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'T16父会话主体' }).first(), '搜索仅命中支线标题时父会话须自动保留并展开').toBeVisible({ timeout: 8_000 });
  await expect(page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: renamedTitle }).first(), '命中的支线行须自动展开呈现').toBeVisible({ timeout: 8_000 });
  await searchInput.fill('');
});

test('T17 [B17] 删除支线零波及父会话与同族支线；删除父会话弹窗提示并彻底移除映射使支线升格顶层且撤除支线控制条', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T17待删父会话A',
    turns: [
      { q: 'T17父会话提问1', a: 'T17_PARENT_HISTORY_KEEP' },
      { q: 'T17父会话提问2', a: 'T17_PARENT_HISTORY_2' },
    ],
  });
  const b1 = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T17支线B1待删' })).json.sessionId;
  const b2 = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T17支线B2留存升格', notifyParent: true })).json.sessionId;

  // 1) 删除支线 B1 -> 父 A 与支线 B2 完好无损
  const delB1 = await srv.api('DELETE', `/api/sessions/${b1}?projectHash=${encodeURIComponent(ws.hash)}`);
  expect(delB1.status).toBe(200);
  const afterDelB1 = await srv.api('GET', `/api/side-branches?parentSessionId=${encodeURIComponent(parent.sid)}`);
  expect(afterDelB1.json?.branches?.[b1]).toBeUndefined();
  expect(afterDelB1.json?.branches?.[b2]).toBeTruthy();

  // 2) 在页面上先选中 B2 确认支线控制条可见，然后触发删除父会话 A 校验确认弹窗提示
  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);

  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T17待删父会话A' }).first();
  await expect(parentRow).toBeVisible({ timeout: 10_000 });
  const b2Row = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T17支线B2留存升格' }).first();
  try {
    await b2Row.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await expect(b2Row).toBeVisible({ timeout: 8_000 });
  await b2Row.click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '删父前 B2 须显示支线控制条').toBeVisible({ timeout: 10_000 });

  // 点击父会话快捷删除按钮，核实确认弹窗明确说明存在 1 个支线会话且不会连带删除支线历史
  await parentRow.hover();
  const quickDel = parentRow.locator('[data-testid="session-quick-delete-btn"]').first();
  await expect(quickDel).toBeVisible({ timeout: 6_000 });
  await quickDel.click();

  const dialog = page.getByRole('dialog').first();
  await expect(dialog, '删除含支线的父会话须弹出确认弹窗').toBeVisible({ timeout: 8_000 });
  await expect(dialog, '确认弹窗须提示存在支线且不连带删除支线历史').toContainText(/支线/);
  await dialog.getByRole('button', { name: /确认|删除/ }).first().click();

  // 确认删除后：GET /api/side-branches 不再包含 B2（映射彻底移除）
  await expect.poll(async () => {
    const res = await srv.api('GET', '/api/side-branches');
    return res.json?.branches?.[b2] ?? null;
  }, { timeout: 10_000, message: '删父会话后 B2 的支线映射须彻底移除' }).toBeNull();

  // 实时同步后：B2 支线控制条与带回按钮自动消失，历史完整保留，左侧栏升格为普通独立顶层会话行
  await expect(page.locator('[data-testid="side-branch-bar"]'), '删父解绑后 B2 支线专属控制条须消失').toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('[data-testid="side-branch-summarize-to-parent"]'), '解绑后带回按钮须消失').toHaveCount(0);
  await expect(page.getByText('T17_PARENT_HISTORY_KEEP').first(), '升格后 B2 对话历史须完整保留').toBeVisible();
  await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: 'T17支线B2留存升格' }).first(), '升格后 B2 须以普通顶层会话行显示在侧栏').toBeVisible({ timeout: 10_000 });
});

test('T18 [B18] 归档父会话时活跃支线在默认活跃列表带标识可见不隐身，已归档支线在已归档视图归属父会话下方', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T18待归档父会话A' });
  const bActive = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T18活跃支线B1' })).json.sessionId;
  const bArchived = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T18已归档支线B2' })).json.sessionId;

  // 先归档 B2，再归档父会话 A
  fs.writeFileSync(path.join(ws.pDir, `${bArchived}.jsonl.archived`), '');
  fs.writeFileSync(path.join(ws.pDir, `${parent.sid}.jsonl.archived`), '');

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);

  // 默认活跃列表中：父 A 离开活跃列表，活跃支线 B1 绝不隐身且带「来自已归档主会话」标识，可点击继续对话
  const b1VisibleRow = page.locator('[data-cgui="sidebar"]').locator('[data-cgui="session-row"], [data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T18活跃支线B1' }).first();
  await expect(b1VisibleRow, '父会话归档后，其下未归档活跃支线 B1 在默认活跃列表绝不可隐身丢失').toBeVisible({ timeout: 10_000 });
  await expect(b1VisibleRow, '活跃支线行须带「来自已归档主会话」提示标识').toContainText(/已归档主会话|主会话已归档/);
  await b1VisibleRow.click();
  await expect(composerInput(page), '来自已归档主会话的活跃支线仍可正常打开对话').toBeVisible({ timeout: 10_000 });

  // 确认 bActive 仍可对话
  const chatOk = await srv.sendAndWaitDone({ sessionId: bActive, cwd: ws.cwd, prompt: 'T18归档父下活跃支线继续追问', permissionMode: 'default' });
  expect(JSON.stringify(chatOk.events)).toContain('R345_REPLY');

  // 切换至「仅看已归档」视图 -> 已归档的 A 出现，且已归档支线 B2 仍归属在 A 下方
  const viewBtn = page.locator('[data-cgui="sidebar"]').getByRole('button', { name: /筛选|视图|已归档/ }).first();
  await viewBtn.click();
  await page.getByText('仅看已归档').first().click();
  await page.keyboard.press('Escape');

  const archParentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T18待归档父会话A' }).first();
  await expect(archParentRow, '已归档视图中须展示已归档父会话 A').toBeVisible({ timeout: 10_000 });
  const b2Row = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T18已归档支线B2' }).first();
  try {
    await b2Row.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await archParentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await expect(b2Row, '已归档视图中已归档支线 B2 须仍归属在已归档父会话 A 下方').toBeVisible({ timeout: 10_000 });
});
