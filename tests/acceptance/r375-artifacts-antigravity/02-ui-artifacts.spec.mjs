// r375-artifacts-antigravity 前端双引擎 Playwright 纯黑盒验收测试（T15–T20，覆盖 §3/A01–A05/A07）
// 仅依据 .devflow/r375-artifacts-antigravity-接口.md 的 data-testid 与交互契约，零内部模块导入。
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  makePng,
  makeStaticSvg,
  startIsolatedServer,
  startTunnelEdgeProxy,
} from './helpers/harness.mjs';
import {
  readUiSelectValue,
  selectUiOption,
} from '../ui-select-helper.mjs';

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    await page.addInitScript(() => {
      try {
        localStorage.setItem('cgui-tour-seen', '1');
        localStorage.setItem('cgui-env-dismissed', '1');
      } catch { /* 忽略 */ }
    });
    for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(api, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true }),
      }));
    }
    await use(page);
    expect(pageErrors, '宿主页不得出现未捕获异常 (pageerror)').toEqual([]);
  },
});

async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    let hit = false;
    for (const label of ['已知晓', '关闭指引', '跳过', '以后再说', '知道了']) {
      const btn = page.getByRole('button', { name: label, exact: true }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(100);
        hit = true;
      }
    }
    if (!hit) break;
  }
}

async function openSeededSession(page, baseUrl, sess) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: sess.wsName }).first();
  await expect(projRow, `工作区树应包含 ${sess.wsName}`).toBeVisible({ timeout: 25_000 });
  await dismissOverlays(page);
  await projRow.scrollIntoViewIfNeeded();
  if ((await projRow.getAttribute('aria-expanded')) !== 'true') {
    await projRow.click();
  }
  const sessRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sess.title }).first();
  await expect(sessRow, `应列出目标会话 ${sess.title}`).toBeVisible({ timeout: 15_000 });
  await sessRow.scrollIntoViewIfNeeded();
  await sessRow.click();
  await page.waitForTimeout(250);
}

async function openArtifactsPanel(page) {
  const panel = page.getByTestId('artifacts-panel');
  if (!(await panel.isVisible().catch(() => false))) {
    const btn = page.getByTestId('session-artifacts-btn').first();
    await expect(btn, '会话头产物按钮应可见').toBeVisible({ timeout: 15_000 });
    await btn.click();
  }
  await expect(panel, '产物面板应展开可见').toBeVisible({ timeout: 15_000 });
  return panel;
}

// ===========================================================================
// T15 [§3/A01] 全部 5 个筛选锚点、代码变更按需加载差异与排除普通源码文件
// ===========================================================================
test('T15 [§3/A01] 五个筛选锚点精确筛选、代码变更按需加载与普通源码文件排除', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't15' });
  try {
    const ws = srv.createWorkspace('t15-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T15 产物筛选面板' });

    const docPath = path.join(ws.cwd, 'docs', 'spec.md');
    const codePath = path.join(ws.cwd, 'src', 'feature.js');
    const refOnlyPath = path.join(ws.cwd, 'src', 'ref-only.js');
    const htmlPath = path.join(ws.cwd, 'docs', 'page.html');
    const svgPath = path.join(ws.cwd, 'docs', 'flow.svg');
    srv.writeDiskFile(refOnlyPath, 'export const ref = 1;\n');

    b.addUser('生成四类产物');
    b.addPlan('# T15 实施计划\n\n- 项 1');
    b.addTodoWrite([{ content: '核查筛选', status: 'in_progress', activeForm: '核查中' }]);
    b.addWrite(docPath, '# T15 Spec\n');
    b.addWrite(codePath, 'export const count = 1;\n');
    b.addEdit(codePath, 'count = 1', 'count = 2');
    srv.writeDiskFile(codePath, 'export const count = 2;\n');
    b.addWrite(htmlPath, '<!doctype html><html><body>T15_HTML_OK</body></html>\n');
    b.addWrite(svgPath, makeStaticSvg('T15_SVG_OK'));
    b.addAssistantText('仅提及普通文件 `src/ref-only.js`，不应进入产物面板。');
    const sess = b.flush();

    const up = await srv.uploadMedia(sess.sid, sess.hash, {
      fileName: 't15-shot.png',
      mimeType: 'image/png',
      bytes: makePng(32, 20),
    });
    expect([200, 201]).toContain(up.status);

    let fileChangesRequests = 0;
    page.on('request', (req) => {
      if (req.url().includes(`/api/sessions/${sess.sid}/file-changes`)) fileChangesRequests += 1;
    });

    await openSeededSession(page, srv.base, sess);
    const panel = await openArtifactsPanel(page);

    // 五个筛选锚点全部可见
    for (const id of [
      'artifacts-filter-all',
      'artifacts-filter-document',
      'artifacts-filter-changes',
      'artifacts-filter-media',
      'artifacts-filter-preview',
    ]) {
      await expect(panel.getByTestId(id), `筛选锚点 ${id} 须可见`).toBeVisible({ timeout: 10_000 });
    }

    // 计划与文档
    await panel.getByTestId('artifacts-filter-document').click();
    await expect(panel.getByTestId('artifact-list')).toContainText('spec.md');
    await expect(panel.getByTestId('artifact-list')).not.toContainText('ref-only.js');

    // 交互预览（网页 + 矢量图）
    await panel.getByTestId('artifacts-filter-preview').click();
    await expect(panel.getByTestId('artifact-list')).toContainText('page.html');
    await expect(panel.getByTestId('artifact-list')).toContainText('flow.svg');

    // 媒体（截图）
    await panel.getByTestId('artifacts-filter-media').click();
    await expect(panel.getByTestId('artifact-list')).toContainText('t15-shot.png');

    // 代码变更：按需加载差异，且不含普通引用文件
    const beforeChanges = fileChangesRequests;
    await panel.getByTestId('artifacts-filter-changes').click();
    await expect.poll(() => fileChangesRequests, { timeout: 10_000, message: '切至代码变更须按需请求 file-changes' }).toBeGreaterThan(beforeChanges);
    await expect(panel).toContainText('feature.js', { timeout: 10_000 });
    await expect(panel).not.toContainText('ref-only.js');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T16 [§3/A02] 底部审阅条状态切换持久化与未提交评论计数展示
// ===========================================================================
test('T16 [§3/A02] artifact-review-bar 状态切换持久化、空评论禁用与 2 条未提交评论计数展示', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't16' });
  try {
    const ws = srv.createWorkspace('t16-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T16 审阅条状态会话' });
    b.addUser('生成设计稿');
    b.addWrite(path.join(ws.cwd, 'docs', 'bar-doc.md'), '# Review Bar Doc\n段落内容\n');
    const sess = b.flush();

    const apiList = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = apiList.json.artifacts.find((a) => a.title === 'bar-doc.md');
    expect(docArt).toBeTruthy();

    await openSeededSession(page, srv.base, sess);
    const panel = await openArtifactsPanel(page);
    await panel.getByTestId('artifacts-filter-document').click();
    await panel.getByTestId('artifact-list').getByText('bar-doc.md').first().click();

    const bar = panel.getByTestId('artifact-review-bar');
    await expect(bar, '底部非阻塞审阅条应可见').toBeVisible({ timeout: 10_000 });

    const statusSel = panel.getByTestId('artifact-review-status-select');
    await expect(statusSel).toBeVisible();
    await expect(statusSel).toBeEnabled();

    const submitBtn = panel.getByTestId('artifact-review-submit-comments');
    await expect(submitBtn).toBeVisible();
    await expect(submitBtn, '无未提交评论时提交按钮必须禁用').toBeDisabled();

    // 切换审阅状态为 changes_requested 并刷新验证持久化
    await selectUiOption(page, statusSel, 'changes_requested');
    await expect.poll(async () => {
      const r = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
      return r.json?.artifacts?.find((a) => a.id === docArt.id)?.reviewState;
    }, { timeout: 8_000 }).toBe('changes_requested');

    // 通过公开 PUT 接口写入 2 条未提交评论，刷新后核验审阅条计数与按钮文案
    const cmtRes = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [
        { id: 't16-c1', artifactId: docArt.id, comment: '补充参数表', selectedText: '段落内容', createdAt: Date.now() },
        { id: 't16-c2', artifactId: docArt.id, comment: '补充示例', createdAt: Date.now() },
      ],
    });
    expect(cmtRes.status).toBe(200);

    await openSeededSession(page, srv.base, sess);
    const panel2 = await openArtifactsPanel(page);
    await panel2.getByTestId('artifact-list').getByText('bar-doc.md').first().click();
    await expect.poll(() => readUiSelectValue(panel2.getByTestId('artifact-review-status-select')), { timeout: 10_000 }).toBe('changes_requested');
    await expect(panel2.getByTestId('artifact-review-bar')).toContainText('2');
    const submitBtn2 = panel2.getByTestId('artifact-review-submit-comments');
    await expect(submitBtn2).toBeEnabled();
    await expect(submitBtn2).toContainText('继续执行并提交 2 条评论');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T17 [§3/A03] 普通态点击提交评论 -> 回填主输入框并聚焦、不发送、不删草稿
// ===========================================================================
test('T17 [§3/A03] 点击继续执行并提交 2 条评论回填主输入框并聚焦、不擅自发送、不删草稿', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't17' });
  try {
    const ws = srv.createWorkspace('t17-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T17 评论回填主框' });
    b.addUser('生成方案文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'proposal.md'), '# Proposal\n需要审查的核心段落\n');
    const sess = b.flush();

    const apiList = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = apiList.json.artifacts.find((a) => a.title === 'proposal.md');
    expect(docArt).toBeTruthy();

    await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [
        { id: 't17-c1', artifactId: docArt.id, comment: 'R375_FIRST_COMMENT', selectedText: '需要审查的核心段落', createdAt: Date.now() },
        { id: 't17-c2', artifactId: docArt.id, comment: 'R375_SECOND_COMMENT', createdAt: Date.now() },
      ],
    });

    // 监测是否发生未经用户点击的自动发送
    let autoSendHit = false;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/(chat|send|messages)/.test(req.url())) autoSendHit = true;
    });

    await openSeededSession(page, srv.base, sess);
    const panel = await openArtifactsPanel(page);
    await panel.getByTestId('artifact-list').getByText('proposal.md').first().click();

    const submitBtn = panel.getByTestId('artifact-review-submit-comments');
    await expect(submitBtn).toContainText('继续执行并提交 2 条评论', { timeout: 10_000 });
    await submitBtn.click();

    const input = page.locator('textarea[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
    await expect(input).toBeFocused({ timeout: 8_000 });
    await expect(input).toHaveValue(/R375_FIRST_COMMENT/);
    await expect(input).toHaveValue(/R375_SECOND_COMMENT/);
    await expect(input).toHaveValue(/需要审查的核心段落/);

    expect(autoSendHit, '点击提交评论不得擅自发送消息').toBe(false);

    const cmtAfter = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    expect(cmtAfter.json?.comments?.length, '回填主框不得立即删除草稿评论').toBe(2);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T18 [§3/A04] 挂起计划审查卡联动批注：带回计划审查卡并保持挂起可操作
// ===========================================================================
test('T18 [§3/A04] 计划审查卡挂起时点击在产物面板批注并带回计划审查卡', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't18' });
  try {
    const ws = srv.createWorkspace('t18-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T18 计划审查卡联动' });
    b.addUser('初始化会话');
    b.addAssistantText('T18_READY');
    const sess = b.flush();

    srv.writeScript('r375-plan-review', [
      { toolCall: { id: 'toolu_r375_plan', name: 'ExitPlanMode', input: { plan: '# R375 待审查计划\n\n- 第一步：整理接口\n- 第二步：补测试' } } },
      { say: 'T18_PLAN_DONE' },
    ]);

    await openSeededSession(page, srv.base, sess);
    const input = page.locator('textarea[data-cgui="composer-input"], [data-cgui="composer"] textarea').first();
    await expect(input).toBeVisible({ timeout: 10_000 });

    // 先切换至 plan（计划模式），确保 ExitPlanMode 触发计划审查卡
    const modeSelector = page.getByTestId('permission-mode-selector').first();
    await expect(modeSelector, '权限模式切换器须可见').toBeVisible({ timeout: 8_000 });
    await modeSelector.click();
    await page.locator('[role="option"][data-mode="plan"]').first().click();

    await input.fill('请输出执行计划 R349_SCRIPT:r375-plan-review');
    await input.press('Enter');

    const planCard = page.locator('[data-cgui="permission-card"]').first();
    await expect(planCard, '挂起的计划审查卡必须可见').toBeVisible({ timeout: 15_000 });
    await expect(planCard).toContainText('R375 待审查计划');

    const openBtn = planCard.getByTestId('plan-review-open-artifacts-btn');
    await expect(openBtn, '计划审查卡须含 plan-review-open-artifacts-btn').toBeVisible({ timeout: 10_000 });
    await openBtn.click();

    const panel = page.getByTestId('artifacts-panel');
    await expect(panel, '点击 plan-review-open-artifacts-btn 后产物面板应展开可见').toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId('artifact-review-bar')).toBeVisible({ timeout: 10_000 });

    // 获取该会话计划产物 ID 并写入 1 条评论
    const listRes = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const planArt = listRes.json.artifacts.find((a) => a.artifactKind === 'plan_doc');
    expect(planArt, '应存在计划产物').toBeTruthy();

    const cmtRes = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [{ id: 't18-c1', artifactId: planArt.id, comment: 'R375_PLAN_FEEDBACK', selectedText: '整理接口', createdAt: Date.now() }],
    });
    expect(cmtRes.status).toBe(200);

    // 重新点击入口刷新审阅条按钮态
    await openBtn.click();
    const submitBtn = panel.getByTestId('artifact-review-submit-comments');
    await expect(submitBtn).toContainText('带回计划审查卡（1 条评论）', { timeout: 10_000 });
    await submitBtn.click();

    // 原计划审查卡必须仍保持挂起可操作，且修改意见框已填入评论并聚焦
    await expect(planCard).toBeVisible();
    const feedbackInput = planCard.locator('textarea, input[type="text"]').first();
    await expect(feedbackInput).toBeFocused({ timeout: 8_000 });
    await expect(feedbackInput).toHaveValue(/R375_PLAN_FEEDBACK/);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T19 [§3/A07] 清理缓存媒体后保留评论并标「缓存已清理」且支持手动删除
// ===========================================================================
test('T19 [§3/A07] 清理缓存媒体后保留评论并标记缓存已清理且可手动删除', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't19' });
  try {
    const ws = srv.createWorkspace('t19-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T19 缓存清理提示' });
    b.addUser('上传截图');
    b.addAssistantText('已准备');
    const sess = b.flush();

    const up = await srv.uploadMedia(sess.sid, sess.hash, {
      fileName: 't19-evicted.png',
      mimeType: 'image/png',
      bytes: makePng(24, 16),
    });
    expect([200, 201]).toContain(up.status);

    await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [{ id: 't19-c1', artifactId: up.json.artifactId, comment: 'R375_EVICTED_COMMENT', createdAt: Date.now() }],
    });

    const del = await srv.api('DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encodeURIComponent(sess.hash)}`);
    expect(del.status).toBe(200);
    expect(del.json.deletedFiles).toBe(1);

    await openSeededSession(page, srv.base, sess);
    const panel = await openArtifactsPanel(page);
    await expect(panel).toContainText('缓存已清理', { timeout: 10_000 });
    await expect(panel).toContainText('R375_EVICTED_COMMENT');

    // 支持手动删除该条评论
    const deleteCmtBtn = panel.getByRole('button', { name: /删除/ }).first();
    await expect(deleteCmtBtn).toBeVisible({ timeout: 8_000 });
    await deleteCmtBtn.click();
    await expect.poll(async () => {
      const r = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
      return r.json?.comments?.length ?? -1;
    }, { timeout: 8_000 }).toBe(0);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T20 [§3/A05] 远程受限公网模式（standard 边缘代理）只读浏览与写控件全禁用
// ===========================================================================
test('T20 [§3/A05] 受限公网模式下只读浏览全筛选（含代码变更）且审阅/提交控件全部禁用', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't20', enableFakeCloudflared: true });
  let edge = null;
  try {
    const ws = srv.createWorkspace('t20-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T20 公网只读会话' });
    const codePath = path.join(ws.cwd, 'src', 'remote.js');
    b.addUser('创建文档与代码');
    b.addWrite(path.join(ws.cwd, 'docs', 'remote-doc.md'), '# Remote ReadOnly\n');
    b.addWrite(codePath, 'export const r = 1;\n');
    b.addEdit(codePath, 'r = 1', 'r = 2');
    srv.writeDiskFile(codePath, 'export const r = 2;\n');
    const sess = b.flush();

    const apiList = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = apiList.json.artifacts.find((a) => a.title === 'remote-doc.md');
    expect(docArt).toBeTruthy();

    await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [{ id: 't20-c1', artifactId: docArt.id, comment: '受限模式只读可见', createdAt: Date.now() }],
    });

    const tun = await srv.startTunnelAndLogin('standard', 'r375-ui-std');
    edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });

    await openSeededSession(page, edge.base, sess);
    const panel = await openArtifactsPanel(page);

    // 只读可切代码变更查看差异
    await panel.getByTestId('artifacts-filter-changes').click();
    await expect(panel).toContainText('remote.js', { timeout: 10_000 });

    // 切回文档预览审阅条：状态选择与提交按钮全部禁用
    await panel.getByTestId('artifacts-filter-document').click();
    await panel.getByTestId('artifact-list').getByText('remote-doc.md').first().click();
    await expect(panel.getByTestId('artifact-review-bar')).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByTestId('artifact-review-status-select'), '受限模式必须禁用审阅状态下拉').toBeDisabled();
    await expect(panel.getByTestId('artifact-review-submit-comments'), '受限模式必须禁用提交评论按钮').toBeDisabled();
  } finally {
    if (edge) await edge.close().catch(() => {});
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.stop();
  }
});
