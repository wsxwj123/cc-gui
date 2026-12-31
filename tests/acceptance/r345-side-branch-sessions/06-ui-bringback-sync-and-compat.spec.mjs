// r345-side-branch-sessions 纯黑盒 UI 验收（三）：T19、T20、T21、T25、T28
// 覆盖 B19(引用到主输入框不自动发)、B20(总结带回零写盘与超时/忙降级)、B21(归档/后台刚删父会话抢点带回降级与收敛)、
// B25(跨重启持久化与双标签页实时增量同步)、B28(跨平台路径、中文输入法 IME、并发写零丢写与存储损坏恢复)
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  startIsolatedServer,
  sha256File,
  assertPublicBranchMeta,
} from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  composerInput,
  stopAllActiveChats,
} from './helpers/ui-helpers.mjs';

let srv;
let ws;

const WEBKIT_NAV_ABORT_NOISE = /due to access control checks/i;

/** r389: 支线控制条选项收进「更多」菜单——打开「更多」菜单并返回菜单定位器。 */
async function openBranchMore(page) {
  const btn = page.locator('[data-testid="side-branch-more-btn"]').first();
  await expect(btn, '支线控制条应有「更多」按钮').toBeVisible({ timeout: 8_000 });
  await btn.click();
  const menu = page.locator('[data-testid="side-branch-more-menu"]').first();
  await expect(menu, '「更多」菜单应弹出').toBeVisible({ timeout: 5_000 });
  return menu;
}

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
  srv = await startIsolatedServer({ tag: 'ui-bringback-sync' });
  ws = srv.createWorkspace('r345-ui-c');
});

test.afterEach(async () => {
  if (srv) {
    srv.setSummaryRule(null);
    await stopAllActiveChats(srv.base);
  }
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

async function openBranchRow(page, parentTitle, branchTitle) {
  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: parentTitle }).first();
  await expect(parentRow).toBeVisible({ timeout: 10_000 });
  const sbRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: branchTitle }).first();
  try {
    await sbRow.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
    await expect(sbRow).toBeVisible({ timeout: 8_000 });
  }
  await sbRow.click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
}

test('T19 [B19] 「引用到主输入框」在父窗格已打开/未打开两种态均保留原草稿追加填入并聚焦，绝不自动发送且刷新保留', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T19引用目标主会话',
    turns: [
      { q: 'T19主会话原问题', a: 'T19_PARENT_BODY' },
      { q: 'T19主会话第二问', a: 'T19_PARENT_BODY_2' },
    ],
  });
  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T19引用源支线' });
  expect(bRes.status).toBe(200);
  const bSid = bRes.json.sessionId;
  srv.writeScript('t19_reply', [{ say: 'T19_QUOTED_CONCLUSION_TEXT' }]);
  await srv.sendAndWaitDone({ sessionId: bSid, cwd: ws.cwd, prompt: '生成待引用回复 R345_SCRIPT:t19_reply', permissionMode: 'default' });

  let autoSentToParent = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/chat')) {
      const body = req.postData() || '';
      if (body.includes(parent.sid)) autoSentToParent += 1;
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });

  // ① 主会话在分屏左格已打开且已有未发草稿，右格分屏打开支线点击「引用到主输入框」
  await openSessionRow(page, 'T19引用目标主会话', { workspaceName: ws.name, waitText: 'T19_PARENT_BODY' });
  const parentInputSingle = composerInput(page);
  await parentInputSingle.fill('用户原草稿前缀：');

  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T19引用目标主会话' }).first();
  const sbRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T19引用源支线' }).first();
  try {
    await sbRow.waitFor({ state: 'visible', timeout: 1_500 });
  } catch {
    await parentRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
  }
  await sbRow.hover();
  await sbRow.locator('[data-testid="side-branch-open-split"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const rightPane = page.locator('[data-testid="pane"]').nth(1);
  await expect(rightPane.getByText('T19_QUOTED_CONCLUSION_TEXT')).toBeVisible({ timeout: 10_000 });
  const quoteBtn = rightPane.locator('[data-testid="turn-quote-to-parent"]').last();
  await expect(quoteBtn, '支线助手回复底栏须提供 [data-testid="turn-quote-to-parent"]').toBeVisible({ timeout: 8_000 });
  await quoteBtn.click();

  const leftInput = composerInput(page.locator('[data-testid="pane"]').first());
  await expect(leftInput, '主会话输入框须被直接聚焦').toBeFocused({ timeout: 6_000 });
  const val1 = await leftInput.inputValue();
  expect(val1, '须保留用户原已键入草稿不覆盖').toContain('用户原草稿前缀：');
  expect(val1, '须追加带来源标题的引用文本').toContain('T19引用源支线');
  expect(val1, '须包含被引用的助手回复正文').toContain('T19_QUOTED_CONCLUSION_TEXT');
  await page.waitForTimeout(400);
  expect(autoSentToParent, '「引用到主输入框」绝不得自动提交发送').toBe(0);

  // 刷新后未发送草稿仍保留
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openSessionRow(page, 'T19引用目标主会话', { workspaceName: ws.name });
  const afterReloadVal = await composerInput(page).inputValue();
  expect(afterReloadVal, '刷新后主会话未发送草稿仍须保留引用内容').toContain('T19_QUOTED_CONCLUSION_TEXT');

  // ② 单窗格主会话未打开（仅打开支线），点击「引用到主输入框」-> 切回主会话并填入聚焦且不自动发送
  await openBranchRow(page, 'T19引用目标主会话', 'T19引用源支线');
  await page.locator('[data-testid="turn-quote-to-parent"]').last().click();
  await expect(page.locator('[data-testid="side-branch-bar"]'), '主会话未打开时点击引用须切回主会话').toHaveCount(0, { timeout: 8_000 });
  await expect(composerInput(page)).toBeFocused({ timeout: 6_000 });
  expect(await composerInput(page).inputValue()).toContain('T19_QUOTED_CONCLUSION_TEXT');
  expect(autoSentToParent, '切回主会话后同样绝不得自动发送').toBe(0);
});

test('T20 [B20] 「总结带回主输入框」零写盘生成摘要填入主输入框不自动发送，空支线 409 与超时 504 / 忙 429 降级提示', async ({ page }) => {
  const parent = srv.seedSession(ws, { title: 'T20摘要主会话' });
  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T20有效摘要支线' });
  expect(bRes.status).toBe(200);
  const bSid = bRes.json.sessionId;
  await srv.sendAndWaitDone({ sessionId: bSid, cwd: ws.cwd, prompt: 'T20多轮支线探讨', permissionMode: 'default' });

  const branchFile = path.join(ws.pDir, `${bSid}.jsonl`);
  const parentSha = sha256File(parent.file);
  const branchSha = sha256File(branchFile);
  srv.setSummaryRule({ text: 'T20_SUMMARY_CONCLUSION_OK：已确认方案可行。' });

  // 1) 空支线直调 summarize -> 409 SESSION_EMPTY
  const bEmptyRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'T20空支线' });
  expect(bEmptyRes.status).toBe(200);
  const emptyBranchSid = bEmptyRes.json.sessionId;
  fs.writeFileSync(path.join(ws.pDir, `${emptyBranchSid}.jsonl`), '');
  const rEmptySum = await srv.api('POST', `/api/side-branches/${emptyBranchSid}/summarize`, { projectHash: ws.hash });
  expect(rEmptySum.status, `空支线摘要应返 409，实际 ${rEmptySum.status}: ${rEmptySum.text}`).toBe(409);
  expect(rEmptySum.json?.code).toBe('SESSION_EMPTY');

  // 2) UI 点击「总结带回主输入框」-> 生成结论摘要填入主输入框聚焦且绝不自动发送，主/支线历史文件 SHA-256 100% 不变
  let autoSent = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/chat') && (req.postData() || '').includes(parent.sid)) autoSent += 1;
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openBranchRow(page, 'T20摘要主会话', 'T20有效摘要支线');

  const sumMenu = await openBranchMore(page);
  const sumBtn = sumMenu.locator('[data-testid="side-branch-summarize-to-parent"]').first();
  await expect(sumBtn, '支线「更多」菜单须提供 [data-testid="side-branch-summarize-to-parent"]').toBeVisible();
  await sumBtn.click();

  await expect(page.locator('[data-testid="side-branch-bar"]'), '摘要成功后须聚焦/切回主会话').toHaveCount(0, { timeout: 15_000 });
  await expect(composerInput(page)).toBeFocused({ timeout: 8_000 });
  expect(await composerInput(page).inputValue(), '主输入框须填入支线中文结论摘要').toContain('T20_SUMMARY_CONCLUSION_OK');
  expect(autoSent, '总结带回绝不得自动发送').toBe(0);
  expect(sha256File(parent.file), '摘要过程绝不得修改主会话历史文件').toBe(parentSha);
  expect(sha256File(branchFile), '摘要过程绝不得修改支线历史文件').toBe(branchSha);

  // 3) 模拟 504 超时与 429 并发忙 -> 弹出非阻塞错误提示且提供降级引用末条回复选项
  await openBranchRow(page, 'T20摘要主会话', 'T20有效摘要支线');
  let mode504 = true;
  await page.route(`**/api/side-branches/${bSid}/summarize`, async (route) => {
    if (mode504) {
      await route.fulfill({
        status: 504,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'SIDE_BRANCH_SUMMARY_TIMEOUT', error: '支线摘要生成超时' }),
      });
    } else {
      await route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'SIDE_BRANCH_SUMMARY_BUSY', error: '支线摘要请求繁忙' }),
      });
    }
  });

  await (await openBranchMore(page)).locator('[data-testid="side-branch-summarize-to-parent"]').first().click();
  await expect(page.getByText(/超时|引用|重试/).first(), '504 超时须给出非阻塞提示与降级/重试选项').toBeVisible({ timeout: 8_000 });

  mode504 = false;
  await (await openBranchMore(page)).locator('[data-testid="side-branch-summarize-to-parent"]').first().click();
  await expect(page.getByText(/繁忙|稍后|引用|重试/).first(), '429 并发忙须给出非阻塞提示与降级选项').toBeVisible({ timeout: 8_000 });
  await page.unroute(`**/api/side-branches/${bSid}/summarize`);
});

test('T21 [B21] 原主会话已归档或后台刚被删尚未同步前抢点带回：不发无意义摘要请求、提供复制剪贴板降级，并收敛解绑态', async ({ page }) => {
  // ① 场景一：原主会话已归档
  const pArch = srv.seedSession(ws, { title: 'T21已归档父会话' });
  const bArch = (await srv.api('POST', '/api/side-branches', { parentSessionId: pArch.sid, projectHash: ws.hash, title: 'T21归档父支线' })).json.sessionId;
  await srv.sendAndWaitDone({ sessionId: bArch, cwd: ws.cwd, prompt: 'T21支线内容', permissionMode: 'default' });
  fs.writeFileSync(path.join(ws.pDir, `${pArch.sid}.jsonl.archived`), '');

  // 直调摘要接口对已归档父必须返 409 PARENT_ARCHIVED 且绝不调用假 CLI 摘要进程
  srv.clearCliLogs();
  const apiArchSum = await srv.api('POST', `/api/side-branches/${bArch}/summarize`, { projectHash: ws.hash });
  expect(apiArchSum.status, `已归档父直调摘要应返 409: ${apiArchSum.text}`).toBe(409);
  expect(apiArchSum.json?.code).toBe('PARENT_ARCHIVED');
  expect(srv.readCliLogs().filter((l) => l.kind === 'oneshot'), '已归档父摘要拦截前绝不得拉起摘要模型进程').toEqual([]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await ensureProjectExpanded(page, ws.name);
  const archSbRow = page.locator('[data-cgui="sidebar"]').getByText('T21归档父支线').first();
  await expect(archSbRow).toBeVisible({ timeout: 10_000 });
  await archSbRow.click();
  await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });

  // 在归档父场景下点击「总结带回主输入框」-> 不发无意义摘要模型调用，弹提示并提供「复制到剪贴板」降级动作
  srv.clearCliLogs();
  await (await openBranchMore(page)).locator('[data-testid="side-branch-summarize-to-parent"]').first().click();
  await expect(page.getByText(/已归档|不可用/).first(), '原主会话已归档时须给出清晰不可用提示').toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole('button', { name: /复制.*剪贴板|复制/ }).first(), '须提供「复制到剪贴板」降级动作').toBeVisible({ timeout: 8_000 });
  expect(srv.readCliLogs().filter((l) => l.kind === 'oneshot'), '前端抢点总结带回对已归档父绝不得触发模型摘要调用').toEqual([]);

  // 点击「引用到主输入框」同样优雅降级不空白跳转
  await page.locator('[data-testid="turn-quote-to-parent"]').last().click();
  await expect(page.getByText(/已归档|不可用/).first()).toBeVisible({ timeout: 8_000 });
  await expect(page.locator('[data-testid="side-branch-bar"]').first(), '不可用降级时不得产生空白跳转').toBeVisible();

  // ② 场景二：原主会话在后台刚被删除、当前页面尚未同步刷新前抢点带回 -> 拒绝、不发摘要模型请求、提供复制降级并收敛解绑态
  const pDel = srv.seedSession(ws, { title: 'T21后台刚删父会话' });
  const bDel = (await srv.api('POST', '/api/side-branches', { parentSessionId: pDel.sid, projectHash: ws.hash, title: 'T21后台删父支线' })).json.sessionId;
  await srv.sendAndWaitDone({ sessionId: bDel, cwd: ws.cwd, prompt: 'T21后台删父支线回复', permissionMode: 'default' });

  await bootApp(page, { baseURL: srv.base, cleanStorage: false });
  await openBranchRow(page, 'T21后台刚删父会话', 'T21后台删父支线');

  // 直接从磁盘删除父会话文件模拟「后台/他端刚删且当前页面尚未收到解绑事件前」的竞态窗口
  fs.unlinkSync(pDel.file);
  srv.clearCliLogs();

  await (await openBranchMore(page)).locator('[data-testid="side-branch-summarize-to-parent"]').first().click();
  await expect(page.getByText(/已删除|不存在|不可用/).first(), '原主会话已删除须给出清晰提示').toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole('button', { name: /复制.*剪贴板|复制/ }).first(), '须提供「复制到剪贴板」降级动作').toBeVisible({ timeout: 8_000 });
  expect(srv.readCliLogs().filter((l) => l.kind === 'oneshot'), '原主会话已删时绝不得发起无意义摘要模型调用').toEqual([]);

  // 确认原主会话已删后须同步刷新收敛本页解绑态（撤除支线控制条与带回按钮）
  await expect(page.locator('[data-testid="side-branch-bar"]'), '确认父已删后须自动收敛解绑撤除支线控制条').toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('[data-testid="side-branch-summarize-to-parent"]')).toHaveCount(0);
});

test('T25 [B25] 跨重启完整恢复持久化元数据（不含内部键）与双浏览器标签页 WS 增量实时同步', async ({ browser }) => {
  // 使用本用例专属隔离实例以安全执行 restart()，不影响同文件其余用例
  const restartSrv = await startIsolatedServer({ tag: 'ui-t25-restart' });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  const errs = [];
  pageA.on('pageerror', (e) => {
    const msg = String(e?.message || e);
    if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
    errs.push(`A:${msg}`);
  });
  pageB.on('pageerror', (e) => {
    const msg = String(e?.message || e);
    if (WEBKIT_NAV_ABORT_NOISE.test(msg)) return;
    errs.push(`B:${msg}`);
  });

  try {
    const rWs = restartSrv.createWorkspace('t25');
    const parent = restartSrv.seedSession(rWs, { title: 'T25跨端同步主会话' });
    const b1Res = await restartSrv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: rWs.hash, title: 'T25重启持久支线1' });
    expect(b1Res.status).toBe(200);
    const b1Sid = b1Res.json.sessionId;
    expect((await restartSrv.api('PATCH', `/api/side-branches/${b1Sid}`, { noTools: true, notifyParent: true })).status).toBe(200);

    // 1) 重启后端，验证持久化完整恢复且不含任何内部键
    await restartSrv.restart();
    const afterRestart = await restartSrv.api('GET', '/api/side-branches');
    expect(afterRestart.status).toBe(200);
    const restored = afterRestart.json?.branches?.[b1Sid];
    expect(restored, '重启后支线元数据须完整恢复').toBeTruthy();
    assertPublicBranchMeta(restored, 'T25 restored');
    expect(restored.parentSessionId).toBe(parent.sid);
    expect(restored.noTools).toBe(true);
    expect(restored.notifyParent).toBe(true);

    // 2) 双标签页实时同步：同时打开 pageA 与 pageB
    await bootApp(pageA, { baseURL: restartSrv.base });
    await bootApp(pageB, { baseURL: restartSrv.base, cleanStorage: false });
    await ensureProjectExpanded(pageA, rWs.name);
    await ensureProjectExpanded(pageB, rWs.name);

    // 在 pageB 展开父会话并观察初始只有 1 条支线
    const pRowB = pageB.locator('[data-cgui="session-row"]').filter({ hasText: 'T25跨端同步主会话' }).first();
    await expect(pRowB).toBeVisible({ timeout: 10_000 });
    await expect(pRowB.locator('[data-testid="session-side-branch-badge"]').first()).toContainText('1');

    // 通过 WS 订阅验证 side-branches:delta 增量事件结构，同时在 pageA 创建第 2 条支线并切换属性
    const wsClient = await restartSrv.openWs();
    try {
      const b2Create = await restartSrv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: rWs.hash, title: 'T25实时同步新支线2' });
      expect(b2Create.status).toBe(200);
      const b2Sid = b2Create.json.sessionId;

      const upsertEv = await wsClient.waitMsg((m) => m?.type === 'side-branches:delta' && m.op === 'upsert' && m.branch?.sessionId === b2Sid, 10_000);
      expect(upsertEv, '新建支线须广播 side-branches:delta upsert 事件').toBeTruthy();
      assertPublicBranchMeta(upsertEv.branch, 'T25 upsertEv.branch');

      // pageB 无需手动刷新页面即自动出现新支线且计数升为 2
      await expect(pRowB.locator('[data-testid="session-side-branch-badge"]').first(), 'pageB 须免刷新实时同步计数为 2').toContainText('2', { timeout: 10_000 });

      // pageB 打开 b2 观测工具开关态；另一端经 PATCH 切换 noTools -> pageB 自动同步
      const b2RowB = pageB.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T25实时同步新支线2' }).first();
      try {
        await b2RowB.waitFor({ state: 'visible', timeout: 1_500 });
      } catch {
        await pRowB.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
      }
      await expect(b2RowB, 'pageB 须免刷新自动现身新支线行').toBeVisible({ timeout: 10_000 });
      await b2RowB.click();
      await expect(pageB.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 8_000 });

      expect((await restartSrv.api('PATCH', `/api/side-branches/${b2Sid}`, { noTools: true })).status).toBe(200);
      await expect(pageB.locator('[data-testid="side-branch-tools-toggle"]').first(), 'pageB 支线工具模式按钮须实时同步为仅对话（零工具）').toContainText(/仅对话|零工具/, { timeout: 10_000 });

      // 删除父会话 -> 广播 detach 事件，pageB 免刷新自动撤除支线控制条
      expect((await restartSrv.api('DELETE', `/api/sessions/${parent.sid}?projectHash=${encodeURIComponent(rWs.hash)}`)).status).toBe(200);
      const detachEv = await wsClient.waitMsg((m) => m?.type === 'side-branches:delta' && m.op === 'detach' && m.parentSessionId === parent.sid, 10_000);
      expect(detachEv, '删父须广播 side-branches:delta detach 事件').toBeTruthy();
      expect(detachEv.detachedIds).toContain(b2Sid);
      await expect(pageB.locator('[data-testid="side-branch-bar"]'), '删父解绑后 pageB 须免刷新自动撤除支线控制条').toHaveCount(0, { timeout: 10_000 });
    } finally {
      wsClient.close();
    }
    expect(errs).toEqual([]);
  } finally {
    await context.close();
    await restartSrv.stop();
  }
});

test('T28 [B28] 跨平台路径兼容、支线重命名中文输入法 IME 守卫、并发写零丢写与损坏存储私密隔离重建', async ({ page }) => {
  const compatSrv = await startIsolatedServer({ tag: 'ui-t28-compat' });
  try {
    const cWs = compatSrv.createWorkspace('t28-Path_Case');
    const parent = compatSrv.seedSession(cWs, { title: 'T28兼容测试主会话' });

    // 1) 记录创建支线前 ~/.claude-gui 下文件清单，黑盒定位持久化元数据文件（绝不猜测内部文件名）
    const guiDir = path.join(compatSrv.home, '.claude-gui');
    const beforeFiles = new Set(fs.readdirSync(guiDir));
    const created = [];
    for (let i = 1; i <= 6; i += 1) {
      const r = await compatSrv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: cWs.hash, title: `T28并发支线-${i}` });
      expect(r.status).toBe(200);
      created.push(r.json.sessionId);
    }

    // 2) 并发 PATCH 6 条支线 -> 重启后全部 6 条修改 100% 留存，零丢写
    const patchRes = await Promise.all(
      created.map((sid, idx) => compatSrv.api('PATCH', `/api/side-branches/${sid}`, {
        noTools: idx % 2 === 0,
        notifyParent: idx % 2 === 1,
      })),
    );
    for (const r of patchRes) expect(r.status).toBe(200);

    await compatSrv.restart();
    const afterConcurrent = await compatSrv.api('GET', '/api/side-branches');
    expect(afterConcurrent.status).toBe(200);
    for (let idx = 0; idx < created.length; idx += 1) {
      const m = afterConcurrent.json?.branches?.[created[idx]];
      expect(m, `并发写重启后支线 ${idx + 1} 不得丢失`).toBeTruthy();
      expect(m.noTools).toBe(idx % 2 === 0);
      expect(m.notifyParent).toBe(idx % 2 === 1);
    }

    // 3) UI 支线重命名中文输入法 IME 验证：keyCode 229 Enter 上屏不误提交、Esc 取消候选不误保存
    await page.setViewportSize({ width: 1400, height: 900 });
    await bootApp(page, { baseURL: compatSrv.base });
    await ensureProjectExpanded(page, cWs.name);
    const pRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T28兼容测试主会话' }).first();
    await expect(pRow).toBeVisible({ timeout: 10_000 });
    const sbRow = page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T28并发支线-1' }).first();
    try {
      await sbRow.waitFor({ state: 'visible', timeout: 1_500 });
    } catch {
      await pRow.locator('button[aria-expanded], [aria-label*="展开"], [title*="展开"]').first().click();
      await expect(sbRow).toBeVisible({ timeout: 8_000 });
    }

    // 触发支线重命名输入框（双击或行操作菜单）
    await sbRow.dblclick();
    const renameInput = page.getByPlaceholder(/自定义标题/).first();
    try {
      await renameInput.waitFor({ state: 'visible', timeout: 2_000 });
    } catch {
      await sbRow.hover();
      await sbRow.locator('[data-testid="session-actions-btn"]').first().click();
      await page.locator('[data-testid="session-actions-rename"]').first().click();
    }
    await expect(renameInput, '重命名输入框须可见').toBeVisible({ timeout: 6_000 });
    await renameInput.fill('输入法组字草稿');

    // 派发 WebKit/macOS IME 上屏 Enter (keyCode: 229) -> 绝不误提交关闭输入框
    await renameInput.evaluate((el) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 229 });
      el.dispatchEvent(ev);
    });
    await expect(renameInput, 'IME 组字按 Enter (keyCode 229) 绝不得误提交').toBeVisible();

    // 派发 IME 取消候选 Esc (isComposing / keyCode 229) 后再正常按 Esc 退出不保存草稿
    await renameInput.evaluate((el) => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'keyCode', { value: 229 });
      el.dispatchEvent(ev);
    });
    await expect(renameInput, 'IME 组字期间按 Esc (keyCode 229) 不得误关输入框').toBeVisible();
    await renameInput.press('Escape');
    await expect(renameInput, '普通 Esc 取消重命名且不保存草稿').toBeHidden({ timeout: 5_000 });
    await expect(page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T28并发支线-1' }).first()).toBeVisible();

    // 4) 黑盒查找存储持久化文件，测试「不可读不覆写」与「内容损坏按私密权限隔离留存后干净重建」
    const storeFileName = fs.readdirSync(guiDir).find((f) => {
      if (!f.endsWith('.json')) return false;
      try {
        const raw = fs.readFileSync(path.join(guiDir, f), 'utf8');
        return raw.includes(created[0]) && raw.includes(parent.sid);
      } catch { return false; }
    });
    expect(storeFileName, `隔离 HOME/.claude-gui 下应落盘支线持久化文件（新增文件=${JSON.stringify([...fs.readdirSync(guiDir)].filter((x) => !beforeFiles.has(x)))}）`).toBeTruthy();
    const storePath = path.join(guiDir, storeFileName);
    const intactBackup = fs.readFileSync(storePath, 'utf8');

    // 4a) 不可读（0o000）时绝不以空数据覆写原文件（POSIX 非 root 生效）
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(storePath, 0o000);
      try {
        await compatSrv.restart();
        const rWriteFail = await compatSrv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: cWs.hash, title: '不可读尝试写' });
        expect([500, 503]).toContain(rWriteFail.status);
      } finally {
        fs.chmodSync(storePath, 0o600);
      }
      expect(fs.readFileSync(storePath, 'utf8'), '持久化文件不可读时绝不得以空数据覆写既有内容').toBe(intactBackup);
    }

    // 4b) 写入损坏 JSON 后重启 -> 损坏文件被隔离留存（私密权限 0600），服务干净重建且可新建支线
    const corruptContent = '{broken_side_branches_json_r345_marker';
    fs.writeFileSync(storePath, corruptContent, { mode: 0o600 });
    await compatSrv.restart();

    const afterCorrupt = await compatSrv.api('GET', '/api/side-branches');
    expect(afterCorrupt.status, '损坏文件重启后服务须干净重建并返回 200').toBe(200);
    expect(afterCorrupt.json?.ok).toBe(true);
    expect(afterCorrupt.json?.branches).toEqual({});

    const quarantined = fs.readdirSync(guiDir).find((f) => {
      if (f === storeFileName) return false;
      try { return fs.readFileSync(path.join(guiDir, f), 'utf8') === corruptContent; } catch { return false; }
    });
    expect(quarantined, '损坏的持久化文件须隔离留存备份不得静默丢弃').toBeTruthy();
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(guiDir, quarantined)).mode & 0o777;
      expect(mode & 0o077, `损坏隔离文件须保持私密权限（无组/其他读权限），实际 0${mode.toString(8)}`).toBe(0);
    }

    // 重建后可正常新建支线
    const rebuiltCreate = await compatSrv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: cWs.hash, title: 'T28重建后新支线' });
    expect(rebuiltCreate.status, `损坏重建后新建支线应返 200: ${rebuiltCreate.text}`).toBe(200);
  } finally {
    await compatSrv.stop();
  }
});
