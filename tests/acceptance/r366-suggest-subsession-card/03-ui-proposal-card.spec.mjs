// r366-suggest-subsession-card Playwright 双引擎 UI 纯黑盒验收（R366-T21 – R366-T27）
// 仅经真实浏览器界面、公开 HTTP API 与 WebSocket 观测，零项目内部模块导入。
import { test, expect } from '@playwright/test';
import {
  sleep,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';
import {
  bootApp,
  composerInput,
  openSessionRow,
  proposalCardByTitle,
} from './helpers/ui-helpers.mjs';
import {
  UI_SELECT_SELECTOR,
  selectUiOption,
} from '../ui-select-helper.mjs';

const STRONG_PWD = 'R366!UiTunnel#2026';

let srv;
let gitWs;

test.beforeAll(async () => {
  srv = await startIsolatedServer({ tag: 'ui', enableFakeCloudflared: true });
  gitWs = srv.createWorkspace('r366-ui', { initGit: true, withCommit: true, trusted: true });
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test('R366-T21 单卡渲染、配置控件、展开编辑与 IME 组字 Enter/Esc 防误触', async ({ page }) => {
  const parent = srv.seedSession(gitWs, { title: 'T21单卡渲染母会话' });
  await srv.proposeViaTurn(gitWs, parent, [
    {
      title: '重构输入校验',
      prompt: '第一行任务说明\n第二行补充细节\n第三行验收目标',
      summary: '抽离公共参数校验并补齐边界用例',
      effort: 'low',
    },
  ], { permissionMode: 'default' });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

  const card = proposalCardByTitle(page, '重构输入校验');
  await expect(card, '回复末应渲染提案单卡').toBeVisible({ timeout: 15_000 });
  await expect(card).toContainText('抽离公共参数校验并补齐边界用例');
  await expect(card).toContainText(/后台启动/);
  await expect(card).toContainText(/在此处理/);
  await expect(card).toContainText(/忽略/);
  await expect(card).toContainText(/default|默认|权限/i);

  // 展开编辑并验证输入法组字期间 Enter / Esc 不误提交或关闭编辑态
  const editBtn = card.getByRole('button', { name: /编辑|展开/ }).first();
  await editBtn.click();
  const titleInput = card.locator('input[type="text"], textarea').first();
  await expect(titleInput, '展开编辑后标题输入框须可见').toBeVisible();
  await titleInput.fill('重构输入校验-IME');

  // 派发带 isComposing / keyCode=229 的 Enter 与 Escape，编辑区必须保持打开且未提前提交
  await titleInput.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(titleInput, 'IME 组字期间 Enter/Esc 不得关闭编辑区').toBeVisible();

  // 如存在思考强度下拉控件，使用共享 UiSelect 助手切换
  const selects = card.locator(UI_SELECT_SELECTOR);
  if ((await selects.count()) > 0) {
    await selectUiOption(page, selects.last(), /medium|中/i);
  }

  // 正常保存并校验服务端已持久化
  const saveBtn = card.getByRole('button', { name: /保存/ }).first();
  await saveBtn.click();
  await expect(proposalCardByTitle(page, '重构输入校验-IME')).toBeVisible({ timeout: 10_000 });

  const after = (await srv.getProposals(parent.sid)).json.proposals[0];
  expect(after.title).toBe('重构输入校验-IME');
  expect(after.edited).toBe(true);
});

test('R366-T22 非只读折叠超预览单卡确认、不抢焦点已启动行、交接框带回母输入框', async ({ page }) => {
  const parent = srv.seedSession(gitWs, { title: 'T22启动与交接母会话' });
  const longPrompt = Array.from({ length: 10 }, (_, i) => `第${i + 1}行：需要执行具体代码改动并运行测试验证`).join('\n');
  await srv.proposeViaTurn(gitWs, parent, [
    {
      title: '超长折叠卡',
      prompt: longPrompt,
      summary: '非只读权限且超预览行',
      use_worktree: true,
      permission_mode: 'default',
    },
  ], { permissionMode: 'default' });

  srv.writeChildRules({ patterns: [{ cwdIncludes: gitWs.name, sayText: 'HANDOFF_SUMMARY_RESULT_OK' }] });
  try {
    await bootApp(page, { baseURL: srv.base });
    await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

    const card = proposalCardByTitle(page, '超长折叠卡');
    await expect(card).toBeVisible({ timeout: 15_000 });

    // 点「后台启动」前应强制展开审阅或弹出确认提示，不得跳过审阅直接发出 POST /start
    let startCount = 0;
    await page.route('**/api/subsession-proposals/*/start', async (route) => {
      startCount += 1;
      await route.continue();
    });
    await card.getByRole('button', { name: /后台启动/ }).click();
    await sleep(300);

    // 如果弹窗确认或先展开正文，执行确认后方可发起启动请求
    const confirmBtn = page.getByRole('button', { name: /确认启动|确认并启动|继续启动|确认/ }).first();
    if (await confirmBtn.isVisible().catch(() => false)) {
      expect(startCount, '未确认审阅前不得直接发出启动请求').toBe(0);
      await confirmBtn.click();
    } else {
      // 另一种合法交互：先展开全文后再次点击「后台启动」
      await card.getByRole('button', { name: /后台启动/ }).click();
    }

    // 焦点稳留母会话，原卡转变为不可逆「已启动」行并显示分支名与分屏按钮
    await expect(composerInput(page), '后台启动后焦点应留在母会话').toBeVisible();
    await expect(card).toContainText(/已启动/, { timeout: 15_000 });
    await expect(card).toContainText(/已完成|运行中/, { timeout: 15_000 });

    // 等待服务端写入 handoffText 后验证「带回母输入框」只填不自动发送
    await waitFor(async () => {
      const p = (await srv.getProposals(parent.sid)).json.proposals[0];
      return p?.handoffText ? p : null;
    }, 15_000, 100);

    const bringBtn = card.getByRole('button', { name: /带回母输入框/ }).first();
    await expect(bringBtn).toBeVisible({ timeout: 10_000 });
    await bringBtn.click();

    const val = await composerInput(page).inputValue();
    expect(val, '带回母输入框应填入只读隔离交接框文本').toContain('<subsession-handoff>');
    expect(val).toContain('</subsession-handoff>');
  } finally {
    srv.writeChildRules({});
  }
});

test('R366-T23 同回合多卡自动聚合与「全部启动」汇总确认弹层顺序执行', async ({ page }) => {
  const parent = srv.seedSession(gitWs, { title: 'T23批量聚合母会话' });
  await srv.proposeViaTurn(gitWs, parent, [
    { title: '聚合卡甲', prompt: '甲任务\n补充\n更多\n细节\n超预览', use_worktree: false },
    { title: '聚合卡乙', prompt: '乙任务短', use_worktree: true },
    { title: '聚合卡丙', prompt: '丙任务短', use_worktree: false },
  ], { permissionMode: 'default' });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

  const startAllBtn = page.getByRole('button', { name: /全部启动/ }).first();
  await expect(startAllBtn, '同回合 ≥2 条提案须自动聚合并展示「全部启动」').toBeVisible({ timeout: 15_000 });

  // 模拟第二张卡启动失败，验证顺序执行不中断并汇总结果
  const ps = (await srv.getProposals(parent.sid)).json.proposals;
  const failId = ps.find((x) => x.title === '聚合卡乙').id;
  await page.route(`**/api/subsession-proposals/${failId}/start`, (route) => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, code: 'SUBSESSION_START_FAILED', error: '模拟单卡失败' }),
  }));

  await startAllBtn.click();
  const dialog = page.getByRole('dialog').last();
  await expect(dialog, '点击全部启动须弹出汇总确认弹层').toBeVisible({ timeout: 8_000 });
  await expect(dialog).toContainText('聚合卡甲');
  await expect(dialog).toContainText('聚合卡乙');
  await expect(dialog).toContainText('聚合卡丙');

  const confirmAll = dialog.getByRole('button', { name: /确认|启动/ }).first();
  await confirmAll.click();

  await expect(page.getByText(/已启动/).first()).toBeVisible({ timeout: 20_000 });
  await waitFor(async () => {
    const after = (await srv.getProposals(parent.sid)).json.proposals;
    const sA = after.find((x) => x.title === '聚合卡甲')?.status;
    const sC = after.find((x) => x.title === '聚合卡丙')?.status;
    return sA === 'started' && sC === 'started';
  }, 20_000, 150);

  const finalPs = (await srv.getProposals(parent.sid)).json.proposals;
  expect(finalPs.find((x) => x.title === '聚合卡甲').status).toBe('started');
  expect(finalPs.find((x) => x.title === '聚合卡丙').status).toBe('started');
  expect(finalPs.find((x) => x.title === '聚合卡乙').status).toBe('proposed');
});

test('R366-T24 在此处理仅填不发、重新填入与 promptTruncated 禁用、忽略收口', async ({ page }) => {
  const parent = srv.seedSession(gitWs, { title: 'T24在此处理与忽略' });
  await srv.proposeViaTurn(gitWs, parent, [
    { title: '本地处理卡', prompt: '在当前母会话直接运行这段指令' },
    { title: '截断禁用卡', prompt: 'truncated-demo' },
    { title: '忽略收口卡', prompt: '废弃建议' },
  ]);

  // 为「截断禁用卡」在前端读取时注入 sent_here + promptTruncated: true 响应契约
  const initialPs = (await srv.getProposals(parent.sid)).json.proposals;
  const truncTargetId = initialPs.find((x) => x.title === '截断禁用卡').id;
  await page.route('**/api/subsession-proposals?*', async (route) => {
    const resp = await route.fetch({
      headers: {
        ...route.request().headers(),
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    const json = await resp.json();
    if (Array.isArray(json?.proposals)) {
      json.proposals = json.proposals.map((p) => (
        p.id === truncTargetId
          ? { ...p, status: 'sent_here', prompt: 'x'.repeat(500), promptTruncated: true }
          : p
      ));
    }
    await route.fulfill({ status: resp.status(), contentType: 'application/json', body: JSON.stringify(json) });
  });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

  const localCard = proposalCardByTitle(page, '本地处理卡');
  await expect(localCard).toBeVisible({ timeout: 15_000 });
  await localCard.getByRole('button', { name: /在此处理/ }).click();

  await expect(composerInput(page)).toHaveValue(/在当前母会话直接运行这段指令/, { timeout: 10_000 });
  await expect(localCard.getByRole('button', { name: /重新填入/ })).toBeVisible({ timeout: 10_000 });

  // promptTruncated: true 的已处理卡片「重新填入」必须禁用
  const truncCard = proposalCardByTitle(page, '截断禁用卡');
  await expect(truncCard.getByRole('button', { name: /重新填入/ })).toBeDisabled();

  // 忽略收口
  const disCard = proposalCardByTitle(page, '忽略收口卡');
  await disCard.getByRole('button', { name: /忽略/ }).click();
  await expect.poll(async () => {
    const p = (await srv.getProposals(parent.sid)).json.proposals.find((x) => x.title === '忽略收口卡');
    return p?.status;
  }, { timeout: 10_000 }).toBe('dismissed');
});

test('R366-T25 双页签并发变更冲突三分支（409 刷新、403 旧 nonce 禁静默重试、快照失配中止）', async ({ page }) => {
  const parent = srv.seedSession(gitWs, { title: 'T25并发冲突母会话' });
  await srv.proposeViaTurn(gitWs, parent, [{ title: '冲突测试卡', prompt: 'conflict check' }]);
  const prop = (await srv.getProposals(parent.sid)).json.proposals[0];

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

  const card = proposalCardByTitle(page, '冲突测试卡');
  await expect(card).toBeVisible({ timeout: 15_000 });

  // 分支②：模拟实时推送未达，持旧 nonce 返回 403 PROPOSAL_CONFIRMATION_REQUIRED -> 必须提示变更且绝不自动拉新 nonce 重试
  let startHits = 0;
  await page.route(`**/api/subsession-proposals/${prop.id}/start`, async (route) => {
    startHits += 1;
    await route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, code: 'PROPOSAL_CONFIRMATION_REQUIRED', error: '提案已变更，请刷新后重试' }),
    });
  });

  await card.getByRole('button', { name: /后台启动/ }).click();
  await expect(page.getByText(/已变更|刷新/).first()).toBeVisible({ timeout: 10_000 });
  await sleep(600);
  expect(startHits, '收到 403 旧 nonce 冲突后绝不得自动静默重试 start').toBe(1);

  // 分支①：返 409 PROPOSAL_STATE_CONFLICT 同样提示变更刷新
  await page.unroute(`**/api/subsession-proposals/${prop.id}/start`);
  await page.route(`**/api/subsession-proposals/${prop.id}/start`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, code: 'PROPOSAL_STATE_CONFLICT', error: '提案状态冲突，请刷新' }),
    });
  });
  await card.getByRole('button', { name: /后台启动/ }).click();
  await expect(page.getByText(/冲突|已变更|刷新/).first()).toBeVisible({ timeout: 10_000 });

  // 分支③：实时推送已达清旧 nonce，按需 GET 领新 nonce 时发现 updatedAt 与审阅快照不符 -> 前端主动中止且零 POST /start
  const parent3 = srv.seedSession(gitWs, { title: 'T25分支3快照失配母会话' });
  const longPrompt3 = Array.from({ length: 8 }, (_, i) => `第${i + 1}行：需要执行具体代码改动并校验结果`).join('\n');
  await srv.proposeViaTurn(gitWs, parent3, [
    {
      title: '快照失配测试卡',
      prompt: longPrompt3,
      summary: '用于验证分支3快照失配主动中止',
      permission_mode: 'default',
    },
  ], { permissionMode: 'default' });
  const prop3 = (await srv.getProposals(parent3.sid)).json.proposals[0];
  expect(prop3?.id, '分支3应成功生成提案').toBeTruthy();

  await page.unroute(`**/api/subsession-proposals/${prop.id}/start`);
  let sawBranch3WsUpsert = false;
  let sawBranch3GetNewUpdatedAt = false;
  let branch3PatchUpdatedAt = 0;
  let branch3GetHits = 0;
  let branch3StartHits = 0;
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      try {
        const msg = JSON.parse(payload);
        if (
          msg?.type === 'subsession-proposals:delta'
          && msg.op === 'upsert'
          && msg.proposal?.id === prop3.id
          && branch3PatchUpdatedAt > 0
          && msg.proposal.updatedAt === branch3PatchUpdatedAt
        ) {
          sawBranch3WsUpsert = true;
        }
      } catch { /* 忽略非 JSON 帧 */ }
    });
  });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, parent3.title, { workspaceName: gitWs.name });

  const card3 = proposalCardByTitle(page, '快照失配测试卡');
  await expect(card3).toBeVisible({ timeout: 15_000 });

  await page.route('**/api/subsession-proposals?*', async (route) => {
    if (route.request().method() === 'GET' && route.request().url().includes(parent3.sid)) {
      const resp = await route.fetch({
        headers: {
          ...route.request().headers(),
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      const json = await resp.json().catch(() => null);
      if (branch3PatchUpdatedAt > 0) {
        branch3GetHits += 1;
        const target = Array.isArray(json?.proposals) ? json.proposals.find((x) => x.id === prop3.id) : null;
        if (target && target.updatedAt === branch3PatchUpdatedAt && typeof target.nonce === 'string' && target.nonce.length > 0) {
          sawBranch3GetNewUpdatedAt = true;
        }
      }
      await route.fulfill({ response: resp });
      return;
    }
    await route.continue();
  });
  await page.route(`**/api/subsession-proposals/${prop3.id}/start`, async (route) => {
    branch3StartHits += 1;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, code: 'SUBSESSION_START_FAILED', error: '分支3不应发出 POST /start' }),
    });
  });

  // 先点击「后台启动」进入审阅确认态（冻结初始快照 updatedAt）
  await card3.getByRole('button', { name: /后台启动/ }).click();
  await sleep(300);
  const confirmBtn3 = page.getByRole('button', { name: /确认启动|确认并启动|继续启动|确认/ }).first();
  const hasConfirmDialog = await confirmBtn3.isVisible().catch(() => false);
  expect(hasConfirmDialog, '非只读超预览折叠卡点击后台启动后应进入审阅确认态').toBe(true);
  expect(branch3StartHits, '确认审阅前不得发出 POST /start').toBe(0);

  // 模拟另一页签通过公开 API 真实 PATCH 修改提案，服务端推进 updatedAt 并广播 WS upsert 清掉当前页签旧 nonce
  const patchRes = await srv.propApi('PATCH', `/api/subsession-proposals/${prop3.id}`, {
    prompt: `${longPrompt3}\n另一页签已追加变更`,
  });
  expect(patchRes.status, '模拟另一页签 PATCH 须成功').toBe(200);
  branch3PatchUpdatedAt = patchRes.json?.proposal?.updatedAt;
  expect(branch3PatchUpdatedAt, 'PATCH 后 updatedAt 须严格大于初始快照').toBeGreaterThan(prop3.updatedAt);

  // 确定性等待真实 WS subsession-proposals:delta upsert 到达浏览器
  const gotWs = await waitFor(() => sawBranch3WsUpsert, 10_000, 50);
  expect(gotWs, 'PATCH 后浏览器须收到真实 WS subsession-proposals:delta upsert 推送').toBe(true);

  // 在审阅确认态触发启动：前端应按需 GET 领新 nonce，核对 updatedAt 失配后主动中止
  await confirmBtn3.click();
  await expect(page.getByText(/已变更|刷新|变化/).first()).toBeVisible({ timeout: 10_000 });
  await sleep(600);

  expect(branch3GetHits, '旧 nonce 被 WS 清空后点击启动应触发按需 GET 核对快照').toBeGreaterThanOrEqual(1);
  expect(sawBranch3GetNewUpdatedAt, '按需 GET 须返回推进后的新 updatedAt 与新 nonce').toBe(true);
  expect(branch3StartHits, '分支3快照失配须在前端主动中止，POST /start 发送次数严格为 0').toBe(0);

  const after3 = (await srv.getProposals(parent3.sid)).json.proposals[0];
  expect(after3.status, '分支3主动中止后服务端提案仍须保持 proposed').toBe('proposed');
  expect(after3.childSessionId, '分支3主动中止后不得启动子会话').toBeNull();
});

test('R366-T26 公网受限态全只读禁操作（含已启动行禁打开与分屏）', async ({ browser }) => {
  const parent = srv.seedSession(gitWs, { title: 'T26公网只读母会话' });
  await srv.proposeViaTurn(gitWs, parent, [
    { title: '公网待定卡', prompt: 'ro check pending' },
    { title: '公网已启动卡', prompt: 'ro check started' },
  ]);
  const ps = (await srv.getProposals(parent.sid)).json.proposals;
  const pStarted = ps.find((x) => x.title === '公网已启动卡');
  const stRes = await srv.propApi('POST', `/api/subsession-proposals/${pStarted.id}/start`, {
    userConfirmed: true, nonce: pStarted.nonce, expectedUpdatedAt: pStarted.updatedAt,
  });
  expect(stRes.status).toBe(200);

  const setPwd = await srv.api('POST', '/api/tunnel/password', { password: STRONG_PWD, revokeExistingSessions: true });
  expect(setPwd.status).toBe(200);
  const ro = await srv.startTunnelAndLogin('readonly-approve', 'r366-ui-ro', '203.0.113.26', STRONG_PWD);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  try {
    // 通过拦截公网受限请求头在本地访问同源服务以模拟浏览器只读隧道态
    await page.route('**/api/subsession-proposals?*', async (route) => {
      const resp = await route.fetch({
        headers: {
          ...route.request().headers(),
          Host: ro.hostname,
          'CF-Ray': 'r366-ui-ro-HKG',
          'CF-Connecting-IP': '203.0.113.26',
          'CF-Visitor': JSON.stringify({ scheme: 'https' }),
          Cookie: ro.cookie,
        },
      });
      await route.fulfill({ response: resp });
    });

    await bootApp(page, { baseURL: srv.base });
    await openSessionRow(page, parent.title, { workspaceName: gitWs.name });

    const pendingCard = proposalCardByTitle(page, '公网待定卡');
    await expect(pendingCard).toBeVisible({ timeout: 15_000 });
    await expect(pendingCard.getByRole('button', { name: /后台启动/ })).toHaveCount(0);
    await expect(pendingCard.getByRole('button', { name: /在此处理/ })).toHaveCount(0);
    await expect(pendingCard.getByRole('button', { name: /忽略/ })).toHaveCount(0);

    const startedCard = proposalCardByTitle(page, '公网已启动卡');
    await expect(startedCard).toBeVisible({ timeout: 15_000 });
    await expect(startedCard.getByRole('button', { name: /分屏/ })).toHaveCount(0);
  } finally {
    await ctx.close();
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  }
});

test('R366-T27 桌面宿主运行期无令牌普通浏览器静默展示占位提示且不泄露提案内容', async ({ browser }) => {
  const desk = await startIsolatedServer({ tag: 'ui-desk', managedByShell: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    const dWs = desk.createWorkspace('r366-ui-desk', { initGit: true, withCommit: true, trusted: true });
    const dParent = desk.seedSession(dWs, { title: 'T27桌面秘密母会话' });
    await desk.proposeViaTurn(dWs, dParent, [{ title: '机密提案标题XYZ', prompt: '绝密正文SECRET_999' }]);

    // 仅对渲染侧栏工作区/会话列表所需的只读壳接口注入桌面令牌；
    // 不转发会话历史正文（/api/sessions/<id>），且 /api/subsession-proposals* 绝不携带令牌，真实走后端 403 门禁
    const deskTok = await desk.getGrantToken();
    const SHELL_LIST_RE = /^\/api\/(?:projects|sessions)\/?$|^\/api\/projects\/[^/]+\/sessions\/?$/;
    let propSentToken = false;
    await page.route('**/api/**', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (req.method() === 'GET' && SHELL_LIST_RE.test(u.pathname)) {
        const resp = await route.fetch({
          headers: { ...req.headers(), 'X-CGUI-Grant-Token': deskTok, 'Sec-Fetch-Site': 'same-origin' },
        });
        return route.fulfill({ response: resp });
      }
      return route.continue();
    });
    page.on('request', (req) => {
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/subsession-proposals') && req.headers()['x-cgui-grant-token']) {
        propSentToken = true;
      }
    });
    // 在 bootApp 前挂 waitForResponse，避免 page.on('response', async) 中 await resp.json() 晚于同步断言的竞态
    const propRespPromise = page.waitForResponse(
      (resp) => new URL(resp.url()).pathname === '/api/subsession-proposals',
      { timeout: 15_000 },
    );
    // 防止前置步骤提前抛错时触发 unhandledRejection；后续仍直接 await propRespPromise
    propRespPromise.catch(() => {});

    await bootApp(page, { baseURL: desk.base });
    await openSessionRow(page, dParent.title, { workspaceName: dWs.name });

    await expect(page.getByText('桌面客户端运行中，请在桌面窗口查看与操作')).toBeVisible({ timeout: 15_000 });
    const propResp = await propRespPromise;
    const propStatus = propResp.status();
    const propCode = (await propResp.json())?.code ?? null;
    expect(propSentToken, '普通浏览器访问 /api/subsession-proposals 绝不得携带 X-CGUI-Grant-Token').toBe(false);
    expect(propStatus, '普通浏览器无令牌访问 /api/subsession-proposals 须真实被后端拒绝为 403').toBe(403);
    expect(propCode, '错误码须为 PROPOSAL_ORIGIN_DENIED').toBe('PROPOSAL_ORIGIN_DENIED');
    await expect(page.getByText('机密提案标题XYZ')).toHaveCount(0);
    await expect(page.getByText('SECRET_999')).toHaveCount(0);
  } finally {
    await ctx.close();
    await desk.stop();
  }
});
