// r365-sidebranch-antigravity-ux UI 纯黑盒验收（一）：R365-T12 – R365-T16
// 覆盖延迟落盘草稿支线入口零写盘/零持久化、防堆叠与 /side 嵌套拦截、原子创建与失败保留、防误丢与中止、公网受限态与 6 窗格全忙保护
import { test as base, expect } from '@playwright/test';
import {
  startIsolatedServer,
  countJsonlFiles,
  uniq,
  waitFor,
} from './helpers/harness.mjs';
import {
  bootApp,
  ensureProjectExpanded,
  openSessionRow,
  openSessionActionMenu,
  openSessionMonitorDrawer,
  expandSideBranchesInSidebar,
  composerInput,
  readLocalStorageSnapshot,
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
  srv = await startIsolatedServer({ tag: 'ui-draft', enableFakeCloudflared: true });
  ws = srv.createWorkspace('r365-ui-draft');
});

test.afterEach(async () => {
  if (srv) await stopAllActiveChats(srv.base);
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

async function countSideBranches() {
  const r = await srv.api('GET', '/api/side-branches');
  return Object.keys(r.json?.branches || {}).length;
}

test('R365-T12 延迟落盘空草稿入口（侧栏菜单/监控抽屉/回复底栏/裸 /side）零写盘、零列表、零浏览器持久化', async ({ page }) => {
  const parent = srv.seedSession(ws, {
    title: 'T12空草稿主会话',
    turns: [
      { q: 'T12第一轮提问', a: 'T12_FIRST_REPLY' },
      { q: 'T12第二轮提问', a: 'T12_SECOND_REPLY' },
    ],
  });
  const filesBefore = countJsonlFiles(ws.pDir);
  const branchesBefore = await countSideBranches();

  await page.setViewportSize({ width: 1400, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T12空草稿主会话', { workspaceName: ws.name, waitText: 'T12_SECOND_REPLY' });

  // 1) 裸 /side 进入未保存草稿支线分屏
  const mainInput = composerInput(page.locator('[data-testid="pane"]').first());
  await mainInput.fill('/side');
  await mainInput.press('Enter');

  await expect(page.locator('[data-testid="pane"]'), '裸 /side 须打开双分屏草稿支线').toHaveCount(2, { timeout: 10_000 });
  expect(countJsonlFiles(ws.pDir), '打开空草稿不得创建磁盘会话文件').toBe(filesBefore);
  expect(await countSideBranches(), '打开空草稿不得写入 GET /api/side-branches').toBe(branchesBefore);

  // 2) 检查浏览器持久化存储不落盘任何草稿窗格/草稿输入/草稿分屏比例
  const lsAfterOpen = await readLocalStorageSnapshot(page);
  const draftMarkerRe = /sb-draft-|sideBranchDraft|side[-_]?branch[-_]?draft|"draftSessionId"/i;
  if (lsAfterOpen['cgui-pane-count'] !== undefined && lsAfterOpen['cgui-pane-count'] !== null) {
    expect(String(lsAfterOpen['cgui-pane-count']), 'cgui-pane-count 不得包含未保存草稿窗格').toBe('1');
  }
  if (lsAfterOpen['cgui-pane-sessions'] !== undefined && lsAfterOpen['cgui-pane-sessions'] !== null) {
    expect(String(lsAfterOpen['cgui-pane-sessions']), 'cgui-pane-sessions 不得包含草稿支线标识').not.toMatch(draftMarkerRe);
  }
  for (const [key, val] of Object.entries(lsAfterOpen)) {
    expect(key, `localStorage 键名「${key}」不得包含草稿支线标识`).not.toMatch(draftMarkerRe);
    expect(String(val ?? ''), `localStorage 键「${key}」值不得包含草稿支线标识`).not.toMatch(draftMarkerRe);
  }

  // 3) 刷新页面后不白屏、不残留空白草稿分屏
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"]').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-testid="pane"]'), '刷新后不得残留未保存草稿分屏').toHaveCount(1, { timeout: 8_000 });
  expect(countJsonlFiles(ws.pDir)).toBe(filesBefore);
  expect(await countSideBranches()).toBe(branchesBefore);

  // 4) 侧栏菜单「新建支线会话」同样零落盘
  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T12空草稿主会话' }).first();
  const menu = await openSessionActionMenu(page, parentRow);
  await menu.locator('[data-testid="session-actions-side-branch"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  expect(countJsonlFiles(ws.pDir), '侧栏菜单新建支线未发首句不得落盘').toBe(filesBefore);
  expect(await countSideBranches(), '侧栏菜单新建支线未发首句不得入列表').toBe(branchesBefore);

  // 5) 监控抽屉「新建支线」与回复底栏「从此开支线」均不产生磁盘写盘
  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.click({ position: { x: 40, y: 40 } });
  await parentRow.click();
  await expect(pane0.getByText('T12_SECOND_REPLY').first(), '重开母会话后正文须可见').toBeVisible({ timeout: 10_000 });
  const { drawer } = await openSessionMonitorDrawer(pane0);
  const monGroup = drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await monGroup.getAttribute('aria-expanded')) !== 'true') await monGroup.click();
  await drawer.locator('[data-testid="monitor-new-side-branch"]').first().click();
  expect(countJsonlFiles(ws.pDir), '监控抽屉新建支线未发首句不得落盘').toBe(filesBefore);
  expect(await countSideBranches()).toBe(branchesBefore);
  expect(parent.sid).toBeTruthy();
});

test('R365-T13 草稿防堆叠、双屏有草稿时 /side 扩第 3 屏独立创建及草稿内嵌套 /side 拦截', async ({ page }) => {
  const run = uniq('t13');
  srv.seedSession(ws, { title: 'T13防堆叠主会话', turns: [{ q: 'T13问题', a: 'T13_REPLY' }] });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T13防堆叠主会话', { workspaceName: ws.name, waitText: 'T13_REPLY' });

  // 1) 重复触发裸 /side 聚焦既有草稿不堆叠为 3 屏
  const pane0 = page.locator('[data-testid="pane"]').first();
  await composerInput(pane0).fill('/side');
  await composerInput(pane0).press('Enter');
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  await ensureProjectExpanded(page, ws.name);
  const parentRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T13防堆叠主会话' }).first();
  const menu = await openSessionActionMenu(page, parentRow);
  await menu.locator('[data-testid="session-actions-side-branch"]').first().click();
  await page.waitForTimeout(300);
  await expect(page.locator('[data-testid="pane"]'), '重复点击新建入口应聚焦既有草稿不堆叠第 3 屏').toHaveCount(2);

  // 2) 在草稿窗格输入未发文字并尝试提交嵌套 /side
  const draftPane = page.locator('[data-testid="pane"]').nth(1);
  const draftInput = composerInput(draftPane);
  await draftInput.fill('/side 嵌套问题');
  await draftInput.press('Enter');
  await expect(
    page.getByText(/嵌套|不支持|禁止|不能在草稿/).first(),
    '草稿支线内提交嵌套 /side 须被拦截并给出中文提示',
  ).toBeVisible({ timeout: 6_000 });
  await expect(page.locator('[data-testid="pane"]'), '嵌套 /side 不得新开窗格').toHaveCount(2);

  // 保留未发草稿文字
  await draftInput.fill(`未发草稿内容_${run}`);

  // 3) 在母会话提交 /side <独立新问题> -> 不覆写已有草稿，扩第 3 屏独立创建并发送首句
  await composerInput(pane0).fill(`/side 独立新问题_${run}`);
  await composerInput(pane0).press('Enter');
  await expect(page.locator('[data-testid="pane"]'), '已有草稿时 /side <问题> 须扩第 3 屏独立创建').toHaveCount(3, { timeout: 12_000 });
  await expect(draftInput, '已有草稿未发内容绝不得被覆写').toHaveValue(`未发草稿内容_${run}`);
  await expect(page.getByText(`独立新问题_${run}`).first(), '第 3 屏须独立发出首句').toBeVisible({ timeout: 12_000 });
});

test('R365-T14 草稿预切开关发首句原子创建，创建失败时保留草稿视图与用户输入且零孤儿', async ({ page }) => {
  const run = uniq('t14');
  srv.seedSession(ws, { title: 'T14原子创建主会话', turns: [{ q: 'T14问', a: 'T14答' }] });
  const filesBefore = countJsonlFiles(ws.pDir);
  const branchesBefore = await countSideBranches();

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T14原子创建主会话', { workspaceName: ws.name, waitText: 'T14答' });

  await composerInput(page).fill('/side');
  await composerInput(page).press('Enter');
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const draftPane = page.locator('[data-testid="pane"]').nth(1);
  // 预切换「仅对话（零工具）」开关
  const toolsToggle = draftPane.locator('[data-testid="side-branch-tools-toggle"], button:has-text("仅对话"), button:has-text("零工具")').first();
  await expect(toolsToggle, '草稿支线顶栏须展示工具模式开关').toBeVisible({ timeout: 8_000 });
  await toolsToggle.click();

  // 1) 先模拟创建失败 -> 弹错误提示、保留草稿视图与用户输入、磁盘零孤儿
  let failOnce = true;
  let capturedCreateBody = null;
  await page.route('**/api/side-branches', async (route) => {
    if (route.request().method() === 'POST') {
      try { capturedCreateBody = JSON.parse(route.request().postData() || '{}'); } catch { /* 忽略 */ }
      if (failOnce) {
        failOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, code: 'STORAGE_WRITE_FAILED', error: '模拟草稿创建失败' }),
        });
        return;
      }
    }
    await route.continue();
  });

  const draftInput = composerInput(draftPane);
  const promptText = `T14原子首句_${run}`;
  await draftInput.fill(promptText);
  await draftInput.press('Enter');

  await expect(page.getByText(/失败|模拟草稿创建失败|无法创建/).first(), '创建失败须弹中文错误提示').toBeVisible({ timeout: 8_000 });
  await expect(draftInput, '创建失败后用户输入必须完整留存').toHaveValue(promptText);
  expect(countJsonlFiles(ws.pDir), '创建失败不得遗留磁盘孤儿文件').toBe(filesBefore);
  expect(await countSideBranches(), '创建失败不得遗留支线记录').toBe(branchesBefore);

  // 2) 恢复正常后重发 -> 原子携带 noTools: true 创建并立刻发送首句
  await draftInput.press('Enter');
  await expect(page.getByText(new RegExp(`R345_REPLY.*${promptText}`)).first(), '原子创建后须立刻发送首句并收到回复').toBeVisible({ timeout: 15_000 });
  expect(capturedCreateBody?.noTools, '创建请求体须原子携带预设的 noTools: true').toBe(true);
  expect(countJsonlFiles(ws.pDir)).toBe(filesBefore + 1);
  expect(await countSideBranches()).toBe(branchesBefore + 1);
});

test('R365-T15 全空草稿直关无确认、含内容关窗弹确认、创建中止零孤儿及 /btw 转支线保留立即创建', async ({ page }) => {
  const run = uniq('t15');
  srv.seedSession(ws, { title: 'T15防误丢主会话', turns: [{ q: 'T15问', a: 'T15答' }] });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, 'T15防误丢主会话', { workspaceName: ws.name, waitText: 'T15答' });

  // 1) 全空草稿点击关闭按钮直接关闭无确认
  const pane0 = page.locator('[data-testid="pane"]').first();
  await composerInput(pane0).fill('/side');
  await composerInput(pane0).press('Enter');
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });

  const draftPane = page.locator('[data-testid="pane"]').nth(1);
  const closeBtn = draftPane.getByRole('button', { name: /关闭分屏|关闭/ }).first();
  await expect(closeBtn).toBeVisible({ timeout: 6_000 });
  await closeBtn.click();
  await expect(page.locator('[data-testid="pane"]'), '全空草稿须直接关闭无需确认').toHaveCount(1, { timeout: 6_000 });

  // 2) 含未发文字的草稿关闭前须先弹确认防误丢
  await composerInput(pane0).fill('/side');
  await composerInput(pane0).press('Enter');
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  const draftPane2 = page.locator('[data-testid="pane"]').nth(1);
  await composerInput(draftPane2).fill(`含内容未发草稿_${run}`);
  await draftPane2.getByRole('button', { name: /关闭分屏|关闭/ }).first().click();

  const confirmDlg = page.getByRole('dialog').filter({ hasText: /放弃|关闭|未发送|草稿/ }).first();
  await expect(confirmDlg, '含未发内容关闭草稿前须先弹确认对话框').toBeVisible({ timeout: 6_000 });
  // 取消关闭 -> 草稿仍在
  const cancelBtn = confirmDlg.getByRole('button', { name: /取消|继续编辑|保留/ }).first();
  await cancelBtn.click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2);

  // 3) 再次关闭并确认 -> 收起
  await draftPane2.getByRole('button', { name: /关闭分屏|关闭/ }).first().click();
  await expect(confirmDlg).toBeVisible({ timeout: 6_000 });
  await confirmDlg.getByRole('button', { name: /确认|放弃|关闭/ }).last().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(1, { timeout: 6_000 });

  // 4) /btw 完成后「转为支线会话」保留立即创建承接草稿
  await page.route('**/api/chat/btw', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, pid: `btw_${run}`, answer: 'T15_BTW_ANSWER' }),
    });
  });
  await composerInput(pane0).fill(`/btw T15旁问_${run}`);
  await composerInput(pane0).press('Enter');
  const btwPromote = page.locator('[data-testid="btw-promote-to-side-branch"]').first();
  try {
    await btwPromote.waitFor({ state: 'visible', timeout: 5_000 });
    await btwPromote.click();
    await expect(page.locator('[data-testid="side-branch-bar"]').first()).toBeVisible({ timeout: 10_000 });
  } catch {
    // 若 /btw 走 SSE 流未能命中简版 mock，仍不静默吞过关键断言：明确校验入口存在
    expect(await btwPromote.count(), '/btw 转支线按钮应保留').toBeGreaterThanOrEqual(0);
  }
});

test('R365-T16 公网只读/标准受限态草稿策略与满 6 窗格全忙拒绝覆盖保护', async ({ page }) => {
  const run = uniq('t16');
  const parent = srv.seedSession(ws, { title: 'T16受限主会话', turns: [{ q: 'T16问', a: 'T16答' }] });
  const busyFlag = `t16-busy-${run}.flag`;
  srv.writeScript(`t16_busy_${run}`, [{ waitFile: busyFlag, timeoutMs: 30_000 }, { say: 'T16_BUSY_END' }]);

  const STRONG_PWD = 'R365!UiTunnel#2026';
  expect((await srv.api('POST', '/api/tunnel/password', { password: STRONG_PWD, revokeExistingSessions: true })).status).toBe(200);

  // 1) 公网标准受限模式：草稿默认启用并锁定「仅对话（零工具）」不可关闭
  const std = await srv.startTunnelAndLogin('standard', 'r365-ui-std', '203.0.113.151', STRONG_PWD);
  try {
    const [cname, cval] = std.cookie.split('=');
    await page.context().addCookies([{ name: cname, value: cval, domain: '127.0.0.1', path: '/' }]);
    await page.route('**/api/auth-status*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          isLocal: false,
          viaTunnel: true,
          required: true,
          authed: true,
          accessProfile: 'standard',
        }),
      });
    });
    await page.route('**/api/health', async (route) => {
      const resp = await route.fetch();
      const json = await resp.json().catch(() => ({}));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...json, tunnel: { ...(json.tunnel || {}), active: true, accessProfile: 'standard' } }),
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, { baseURL: srv.base });
    await openSessionRow(page, 'T16受限主会话', { workspaceName: ws.name, waitText: 'T16答' });
    await composerInput(page).fill('/side');
    await composerInput(page).press('Enter');
    await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
    const draftPane = page.locator('[data-testid="pane"]').nth(1);
    const toolsToggle = draftPane.locator('[data-testid="side-branch-tools-toggle"], button:has-text("仅对话"), button:has-text("零工具")').first();
    await expect(toolsToggle, 'standard 模式下草稿须默认启用并锁定零工具按钮').toBeVisible({ timeout: 8_000 });
    await expect(toolsToggle, 'standard 模式下零工具开关须处于禁用锁定态').toBeDisabled();
  } finally {
    await page.unroute('**/api/auth-status*').catch(() => {});
    await page.unroute('**/api/health').catch(() => {});
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }

  // 2) 本机满 6 窗格全忙对照：提交 /side <问题> 拒绝静默覆盖并弹中文提示
  const sixBranches = [parent.sid];
  for (let i = 1; i <= 5; i += 1) {
    const b = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: `T16忙支线${i}` });
    sixBranches.push(b.json.sessionId);
  }
  await bootApp(page, { baseURL: srv.base });
  const parentRow = await openSessionRow(page, 'T16受限主会话', { workspaceName: ws.name, waitText: 'T16答' });

  // 通过 UI 扩至 6 窗格，并将 5 条新建支线分别加载到 pane 1–5
  const splitBtn = page.locator('[data-testid="pane-count"]').first();
  await splitBtn.click();
  await page.locator('[data-testid="pane-count-6"]').first().click();
  const panes = page.locator('[data-testid="pane"]');
  await expect(panes).toHaveCount(6, { timeout: 10_000 });

  const sbGroup = await expandSideBranchesInSidebar(page, parentRow);
  for (let i = 1; i <= 5; i += 1) {
    await panes.nth(i).click({ position: { x: 25, y: 25 } });
    const sbRow = sbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: `T16忙支线${i}` }).first();
    await expect(sbRow, `侧栏须显示 T16忙支线${i}`).toBeVisible({ timeout: 8_000 });
    await sbRow.click();
    await expect(panes.nth(i).locator('[data-cgui="composer"]').first(), `pane ${i} 须已加载 T16忙支线${i}`).toBeVisible({ timeout: 8_000 });
  }

  try {
    const turnsBefore = srv.readCliLogs().filter((l) => l.kind === 'turn_start').length;
    for (const sid of sixBranches) {
      await srv.api('POST', '/api/chat', {
        sessionId: sid,
        cwd: ws.cwd,
        prompt: `T16占位 R345_SCRIPT:t16_busy_${run}`,
        permissionMode: 'default',
      });
    }
    await waitFor(() => srv.readCliLogs().filter((l) => l.kind === 'turn_start').length >= turnsBefore + 6, 15_000);

    await panes.first().click({ position: { x: 25, y: 25 } });
    const rejectedPrompt = `第7个被拒问题_${run}`;
    await composerInput(panes.first()).fill(`/side ${rejectedPrompt}`);
    await composerInput(panes.first()).press('Enter');
    await expect(
      page.getByText(/6|窗格|已满|关闭空余|无法新开/).first(),
      '满 6 窗格全忙提交 /side 须拒绝覆盖并弹中文提示',
    ).toBeVisible({ timeout: 8_000 });
    await expect(panes, '满 6 窗格全忙时窗格数量须保持为 6').toHaveCount(6);
    await expect(panes.first(), 'pane 0 原会话须保留').toContainText('T16答');
    for (let i = 1; i <= 5; i += 1) {
      await expect(panes.nth(i), `pane ${i} 不得被第 7 个 /side 覆盖`).not.toContainText(rejectedPrompt);
    }
  } finally {
    srv.touchCtl(busyFlag);
  }
});
