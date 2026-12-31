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

/** r389: 支线控制条选项收进「更多」菜单——打开指定窗格(或整页首个)的「更多」菜单并返回菜单定位器。 */
async function openBranchMore(page, paneIndex = null) {
  const btn = paneIndex == null
    ? page.locator('[data-testid="side-branch-more-btn"]').first()
    : page.locator('[data-testid="pane"]').nth(paneIndex).locator('[data-testid="side-branch-more-btn"]').first();
  await expect(btn, '支线控制条应有「更多」按钮').toBeVisible({ timeout: 8_000 });
  await btn.click();
  const menu = page.locator('[data-testid="side-branch-more-menu"]').first();
  await expect(menu, '「更多」菜单应弹出').toBeVisible({ timeout: 5_000 });
  return menu;
}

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

  // 5) 监控抽屉「新建支线」不产生磁盘写盘
  const pane0 = page.locator('[data-testid="pane"]').first();
  await pane0.click({ position: { x: 40, y: 40 } });
  await parentRow.click();
  await expect(pane0.getByText('T12_SECOND_REPLY').first(), '重开母会话后正文须可见').toBeVisible({ timeout: 10_000 });
  const { drawer } = await openSessionMonitorDrawer(pane0);
  const monGroup = drawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
  if ((await monGroup.getAttribute('aria-expanded')) !== 'true') await monGroup.click();
  await drawer.locator('[data-testid="monitor-new-side-branch"]').first().click();
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  expect(countJsonlFiles(ws.pDir), '监控抽屉新建支线未发首句不得落盘').toBe(filesBefore);
  expect(await countSideBranches()).toBe(branchesBefore);

  // 6) 回复底栏「从此开支线」入口：同样打开纯内存草稿支线分屏、零 POST /api/side-branches、零 Web Storage 写入
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(1, { timeout: 10_000 });
  await openSessionRow(page, 'T12空草稿主会话', { workspaceName: ws.name, waitText: 'T12_SECOND_REPLY' });

  let postSideBranchCount = 0;
  const onReq = (req) => {
    if (req.method() === 'POST' && /\/api\/side-branches(?:$|\?)/.test(req.url())) {
      postSideBranchCount += 1;
    }
  };
  page.on('request', onReq);
  try {
    const turnPane0 = page.locator('[data-testid="pane"]').first();
    const targetReply = turnPane0.getByText('T12_SECOND_REPLY').first();
    await targetReply.hover();
    const turnForkBtn = turnPane0.locator('[data-testid="turn-open-side-branch"]').last();
    await expect(turnForkBtn, '助手回复底栏须展示「从此开支线」按钮').toBeVisible({ timeout: 8_000 });
    await turnForkBtn.click();

    await expect(page.locator('[data-testid="pane"]'), '回复底栏「从此开支线」须打开双分屏草稿支线').toHaveCount(2, { timeout: 10_000 });
    await page.waitForTimeout(300);
    expect(postSideBranchCount, '点击回复底栏「从此开支线」不得调用 POST /api/side-branches').toBe(0);
    expect(countJsonlFiles(ws.pDir), '回复底栏打开空草稿不得创建磁盘文件').toBe(filesBefore);
    expect(await countSideBranches(), '回复底栏打开空草稿不得写入 GET /api/side-branches').toBe(branchesBefore);

    const lsTurn = await readLocalStorageSnapshot(page);
    const ssTurn = await page.evaluate(() => {
      const out = {};
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const k = sessionStorage.key(i);
        out[k] = sessionStorage.getItem(k);
      }
      return out;
    });
    for (const [storeName, snap] of [['localStorage', lsTurn], ['sessionStorage', ssTurn]]) {
      for (const [key, val] of Object.entries(snap)) {
        expect(key, `${storeName} 键名「${key}」不得包含草稿支线标识`).not.toMatch(draftMarkerRe);
        expect(String(val ?? ''), `${storeName} 键「${key}」值不得包含草稿支线标识`).not.toMatch(draftMarkerRe);
      }
    }

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="pane"]'), '从回复底栏打开空草稿刷新后不得残留草稿分屏').toHaveCount(1, { timeout: 10_000 });
    expect(await countSideBranches(), '刷新后 GET /api/side-branches 计数仍须为 0').toBe(branchesBefore);
  } finally {
    page.off('request', onReq);
  }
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
  const draftMenu = await openBranchMore(page, 1);
  const toolsToggle = draftMenu.locator('[data-testid="side-branch-tools-toggle"]').first();
  await expect(toolsToggle, '草稿支线「更多」菜单须展示工具模式开关').toBeVisible({ timeout: 8_000 });
  await toolsToggle.click();
  await expect(page.locator('[data-testid="side-branch-more-menu"]')).toHaveCount(0, { timeout: 5_000 });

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

  // 4) 创建进行中关闭草稿分屏 -> 前端立即中止 POST /api/side-branches，服务端/侧栏/监控抽屉零孤儿残留
  const filesBeforeAbort = countJsonlFiles(ws.pDir);
  const branchesBeforeAbort = await countSideBranches();
  await composerInput(pane0).fill('/side');
  await composerInput(pane0).press('Enter');
  await expect(page.locator('[data-testid="pane"]')).toHaveCount(2, { timeout: 10_000 });
  const abortPane = page.locator('[data-testid="pane"]').nth(1);
  const abortPrompt = `T15中止创建_${run}`;

  let markPostStarted;
  const postStarted = new Promise((resolve) => { markPostStarted = resolve; });
  let releasePostGate;
  const postGate = new Promise((resolve) => { releasePostGate = resolve; });
  let postWasAborted = false;

  const onAbortFail = (req) => {
    if (req.method() === 'POST' && /\/api\/side-branches(?:$|\?)/.test(req.url())) {
      const errText = String(req.failure()?.errorText || '');
      if (/abort|cancel/i.test(errText)) postWasAborted = true;
    }
  };
  page.on('requestfailed', onAbortFail);

  const abortRouteHandler = async (route) => {
    if (route.request().method() === 'POST') {
      markPostStarted();
      await postGate;
      await route.continue().catch(() => {});
      return;
    }
    await route.continue();
  };
  await page.route('**/api/side-branches', abortRouteHandler);

  try {
    await composerInput(abortPane).fill(abortPrompt);
    await composerInput(abortPane).press('Enter');
    await postStarted;

    // 创建请求在途时立即关闭草稿分屏
    await abortPane.getByRole('button', { name: /关闭分屏|关闭/ }).first().click();
    const abortDlg = page.getByRole('dialog').filter({ hasText: /放弃|关闭|取消|创建|草稿/ }).first();
    if (await abortDlg.isVisible({ timeout: 600 }).catch(() => false)) {
      await abortDlg.getByRole('button', { name: /确认|放弃|关闭/ }).last().click();
    }
    await expect(page.locator('[data-testid="pane"]'), '创建进行中关闭草稿须收起为单屏').toHaveCount(1, { timeout: 8_000 });
    await page.waitForTimeout(200);
    expect(postWasAborted, '关闭创建中的草稿分屏须立即中止 POST /api/side-branches 请求').toBe(true);
    releasePostGate();
    await page.waitForTimeout(300);

    expect(await countSideBranches(), '中止创建后 GET /api/side-branches 不得残留孤儿支线').toBe(branchesBeforeAbort);
    expect(countJsonlFiles(ws.pDir), '中止创建后磁盘不得残留孤儿会话文件').toBe(filesBeforeAbort);

    // 侧栏与监控抽屉不残留脏支线
    await ensureProjectExpanded(page, ws.name);
    await expect(page.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: abortPrompt })).toHaveCount(0);
    const { drawer: monDrawer } = await openSessionMonitorDrawer(pane0);
    await expect(monDrawer.getByText(abortPrompt)).toHaveCount(0);
    await pane0.locator('[data-testid="session-monitor-toggle"]').first().click();
  } finally {
    releasePostGate();
    page.off('requestfailed', onAbortFail);
    await page.unroute('**/api/side-branches', abortRouteHandler).catch(() => {});
  }

  // 5) /btw 完成后「转为支线会话」保留立即创建承接草稿并真实落盘 1 条支线（零 try/catch 恒真断言）
  const branchesBeforeBtw = await countSideBranches();
  const btwAnswer = `T15_BTW_ANSWER_${run}`;
  await page.route('**/api/chat/btw', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/x-ndjson',
      body: `${JSON.stringify({ delta: btwAnswer })}\n${JSON.stringify({ done: true })}\n`,
    });
  });
  try {
    await composerInput(pane0).fill(`/btw T15旁问_${run}`);
    await composerInput(pane0).press('Enter');
    const btwBox = page.getByPlaceholder(/继续旁问/).first();
    await expect(btwBox, '/btw 提交后须打开旁问浮窗').toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(btwAnswer).first(), '旁问浮窗须渲染 NDJSON 流答案').toBeVisible({ timeout: 10_000 });

    const btwPromote = page.locator('[data-testid="btw-promote-to-side-branch"]').first();
    await expect(btwPromote, '/btw 完成后须可见「转为支线会话」按钮').toBeVisible({ timeout: 8_000 });
    await expect(btwPromote, '/btw 完成后「转为支线会话」按钮须处于启用态').toBeEnabled({ timeout: 8_000 });
    await btwPromote.click();

    await expect(page.locator('[data-testid="side-branch-bar"]').first(), '点击转支线后须进入正式支线控制条').toBeVisible({ timeout: 12_000 });
    await expect(btwBox, '转支线成功后须收起原旁问浮窗').toBeHidden({ timeout: 8_000 });
    const branchInputVal = await composerInput(page.locator('[data-testid="pane"]').last()).inputValue();
    expect(branchInputVal, '新建支线输入框须承接 /btw 问答内容').toContain(btwAnswer);
    expect(await countSideBranches(), '/btw 转支线后须真正落盘 1 条支线').toBe(branchesBeforeBtw + 1);
  } finally {
    await page.unroute('**/api/chat/btw').catch(() => {});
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
    const stdMenu = await openBranchMore(page, 1);
    const toolsToggle = stdMenu.locator('[data-testid="side-branch-tools-toggle"]').first();
    await expect(toolsToggle, 'standard 模式下草稿「更多」菜单须展示并锁定零工具开关').toBeVisible({ timeout: 8_000 });
    await expect(toolsToggle, 'standard 模式下零工具开关须处于禁用锁定态').toBeDisabled();
    await page.keyboard.press('Escape');
  } finally {
    await page.unroute('**/api/auth-status*').catch(() => {});
    await page.unroute('**/api/health').catch(() => {});
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }

  // 1.5) 公网 readonly-approve 模式：禁用新建草稿、发送与既有支线全部写控件
  const roBranchRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: parent.sid,
    projectHash: ws.hash,
    title: 'T16只读态既有支线',
  });
  expect(roBranchRes.status).toBe(200);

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
        accessProfile: 'readonly-approve',
      }),
    });
  });
  await page.route('**/api/health', async (route) => {
    const resp = await route.fetch();
    const json = await resp.json().catch(() => ({}));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...json, tunnel: { ...(json.tunnel || {}), active: true, accessProfile: 'readonly-approve' } }),
    });
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootApp(page, { baseURL: srv.base });
    const roParentRow = await openSessionRow(page, 'T16受限主会话', { workspaceName: ws.name, waitText: 'T16答' });

    // 侧栏菜单新建支线入口禁用/不可创建草稿
    const roMenu = await openSessionActionMenu(page, roParentRow);
    const roNewBtn = roMenu.locator('[data-testid="session-actions-side-branch"]').first();
    if (await roNewBtn.count() > 0 && await roNewBtn.isVisible().catch(() => false)) {
      await expect(roNewBtn, 'readonly-approve 下侧栏「新建支线会话」须禁用').toBeDisabled();
    }
    await page.keyboard.press('Escape');

    // 回复底栏「从此开支线」禁用或隐藏
    const roTurnFork = page.locator('[data-testid="turn-open-side-branch"]').first();
    if (await roTurnFork.count() > 0 && await roTurnFork.isVisible().catch(() => false)) {
      await expect(roTurnFork, 'readonly-approve 下回复底栏「从此开支线」须禁用').toBeDisabled();
    }

    // 监控抽屉「新建支线」禁用或隐藏
    const roPane0 = page.locator('[data-testid="pane"]').first();
    const { drawer: roDrawer } = await openSessionMonitorDrawer(roPane0);
    const roMonGroup = roDrawer.locator('[data-testid="session-monitor-group-side-branches"]').first();
    if (await roMonGroup.count() > 0 && (await roMonGroup.getAttribute('aria-expanded')) !== 'true') {
      await roMonGroup.click();
    }
    const roMonNew = roDrawer.locator('[data-testid="monitor-new-side-branch"]').first();
    if (await roMonNew.count() > 0 && await roMonNew.isVisible().catch(() => false)) {
      await expect(roMonNew, 'readonly-approve 下监控抽屉「新建支线」须禁用').toBeDisabled();
    }
    await roPane0.locator('[data-testid="session-monitor-toggle"]').first().click();

    // 输入区禁用发送（不可通过 /side 创建草稿）
    const roInput = composerInput(roPane0);
    if (await roInput.isEnabled().catch(() => false)) {
      await roInput.fill('/side');
      await roInput.press('Enter');
      await page.waitForTimeout(300);
      await expect(page.locator('[data-testid="pane"]'), 'readonly-approve 下裸 /side 不得创建草稿分屏').toHaveCount(1);
    } else {
      await expect(roInput, 'readonly-approve 下输入框应禁用').toBeDisabled();
    }

    // 打开已有正式支线，校验写控件全部处于禁用态
    const roSbGroup = await expandSideBranchesInSidebar(page, roParentRow);
    await roSbGroup.locator('[data-testid="sidebar-side-branch-row"]').filter({ hasText: 'T16只读态既有支线' }).first().click();
    const roBar = page.locator('[data-testid="side-branch-bar"]').first();
    await expect(roBar, '打开已有正式支线须展示控制条').toBeVisible({ timeout: 10_000 });

    const roMoreMenu = await openBranchMore(page);
    for (const testId of [
      'side-branch-tools-toggle',
      'side-branch-notify-toggle',
      'side-branch-summarize-to-parent',
    ]) {
      const ctrl = roMoreMenu.locator(`[data-testid="${testId}"]`).first();
      await expect(ctrl, `readonly-approve 下 ${testId} 须存在且禁用（不可写）`).toBeVisible({ timeout: 6_000 });
      await expect(ctrl, `readonly-approve 下 ${testId} 须处于禁用态`).toBeDisabled();
    }
    await expect(
      roMoreMenu.locator('[data-testid="side-branch-promote"]'),
      'readonly-approve 下升格按钮（side-branch-promote）须隐藏',
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    await page.unroute('**/api/auth-status*').catch(() => {});
    await page.unroute('**/api/health').catch(() => {});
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
    if (i === 1) {
      const p1Menu = await openBranchMore(page, i);
      await expect(
        p1Menu.locator('[data-testid="side-branch-promote"]').first(),
        '本机正常态正式支线「更多」菜单须展示升格按钮（side-branch-promote）',
      ).toBeVisible({ timeout: 6_000 });
      await page.keyboard.press('Escape');
    }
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
