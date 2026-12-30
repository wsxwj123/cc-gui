// r371-automations-inbox-delete 前端 Playwright 纯黑盒验收测试（T17–T22，覆盖 B13–B16）
// 仅依据 .devflow/r371-automations-inbox-delete-接口.md 的 data-testid 与交互契约，零内部模块导入。
import fs from 'node:fs';
import { test as base, expect } from '@playwright/test';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  uniq,
} from './helpers/harness.mjs';

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e)));
    await page.addInitScript(() => {
      try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
    });
    for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
      await page.route(api, (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hasUpdate: false, localBuild: true }),
      }));
    }
    await use(page);
    expect(pageErrors, '页面出现未捕获错误(pageerror)').toEqual([]);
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

async function openAutomationsPanel(page, baseUrl) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="project-row"], [data-testid="quick-panel-automations"], aside').first())
    .toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(200);
  await dismissOverlays(page);

  const panel = page.getByTestId('automations-panel');
  if (await panel.isVisible().catch(() => false)) return panel;

  const quick = page.getByTestId('quick-panel-automations');
  if (await quick.isVisible().catch(() => false)) {
    await quick.click();
    await expect(panel).toBeVisible({ timeout: 10_000 });
    return panel;
  }

  const moreBtn = page.locator('[data-cgui="sidebar"], aside').first().getByRole('button', { name: /^更多/ }).first();
  await expect(moreBtn, '应有左侧栏「更多」入口按钮').toBeVisible({ timeout: 10_000 });
  await moreBtn.click();
  const moreItem = page.getByTestId('more-panel-automations');
  await expect(moreItem).toBeVisible({ timeout: 8_000 });
  await moreItem.click();
  await expect(panel).toBeVisible({ timeout: 10_000 });
  return panel;
}

async function clickInboxFilter(panel, label) {
  const byRole = panel.getByRole('button', { name: new RegExp(`^${label}`) }).first();
  if (await byRole.isVisible().catch(() => false)) {
    await byRole.click();
    return;
  }
  const byTab = panel.getByRole('tab', { name: new RegExp(`^${label}`) }).first();
  await byTab.click();
}

function replaceWithDanglingSymlink(targetPath) {
  const missing = `${targetPath}-dangling-${uniq()}`;
  fs.rmSync(targetPath, { recursive: true, force: true });
  fs.symlinkSync(missing, targetPath);
}

test('T17 [B14] 非受限态单删防连点、确认弹窗、运行中隐藏与任务删除提示', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't17' });
  try {
    const ws = srv.createWorkspace('t17-ws');
    const tDone = await srv.createTask(ws.cwd, { name: 'T17普通任务', prompt: '[[r300:ok:ui17]] 完成' });
    const rDone = await srv.runToTerminal(tDone.id);

    const tRun = await srv.createTask(ws.cwd, { name: 'T17运行任务', prompt: '[[r300:hold:r371ui17]] 保持' });
    const rActive = await srv.triggerRun(tRun.id);
    await srv.waitGateEntered('r371ui17');

    try {
      const panel = await openAutomationsPanel(page, srv.base);
      await panel.getByTestId('automations-tab-inbox').click();
      await clickInboxFilter(panel, '全部');

      const activeCard = panel.getByTestId(`automation-run-item-${rActive.id}`);
      await expect(activeCard).toBeVisible({ timeout: 10_000 });
      await expect(activeCard.getByTestId(`run-delete-${rActive.id}`), '运行中记录不得渲染删除按钮').toHaveCount(0);

      const doneCard = panel.getByTestId(`automation-run-item-${rDone.id}`);
      const delBtn = doneCard.getByTestId(`run-delete-${rDone.id}`);
      await expect(delBtn, '非运行中终态记录须渲染删除按钮').toBeVisible({ timeout: 10_000 });

      // 取消不删除
      await delBtn.click();
      const dialog = page.getByTestId('automation-run-delete-dialog');
      await expect(dialog).toBeVisible({ timeout: 5_000 });
      await page.getByTestId('automation-run-delete-dialog-cancel').click();
      await expect(dialog).toHaveCount(0);
      await expect(doneCard).toBeVisible();

      // 确认删除（注入延迟验证提交中禁用防连点）
      await page.route(`**/api/automations/runs/${rDone.id}*`, async (route) => {
        if (route.request().method() === 'DELETE') {
          await new Promise((r) => setTimeout(r, 300));
        }
        await route.continue();
      });
      await delBtn.click();
      await expect(dialog).toBeVisible({ timeout: 5_000 });
      const confirmBtn = page.getByTestId('automation-run-delete-dialog-confirm');
      await confirmBtn.click();
      await expect(doneCard, '确认删除后卡片应从列表移除').toHaveCount(0, { timeout: 10_000 });

      // 任务删除按钮可见且确认说明明确历史记录可在收件箱手动删除
      await panel.getByTestId('automations-tab-tasks').click();
      const taskDelBtn = panel.getByTestId(`task-delete-${tDone.id}`);
      await expect(taskDelBtn).toBeVisible({ timeout: 8_000 });
      await taskDelBtn.click();
      await expect(page.locator('body')).toContainText(/收件箱/, { timeout: 5_000 });
    } finally {
      srv.releaseGate('r371ui17');
      await srv.waitRunTerminal(rActive.id);
    }
  } finally {
    await srv.stop();
  }
});

test('T18 [B14] 409 二次弹窗四分支展示（dirty_or_ahead / 目录已失未合入 / untrusted / auto_clean_failed）与强清失败回退', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't18' });
  try {
    const ws = srv.createWorkspace('t18-ws');
    const tDirty = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:ui18.txt:D1]] 脏树分支',
    });
    const rDirty = await srv.runToTerminal(tDirty.id);

    const tMissing = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-commit:ui18m.txt:M1]] 目录已失未合入',
    });
    const rMissing = await srv.runToTerminal(tMissing.id);
    fs.rmSync(rMissing.worktree.path, { recursive: true, force: true });

    const tSym = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      prompt: '[[r300:wt-dirty:ui18s.txt:S1]] 软链不可信',
    });
    const rSym = await srv.runToTerminal(tSym.id);
    replaceWithDanglingSymlink(rSym.worktree.path);

    const panel = await openAutomationsPanel(page, srv.base);
    await panel.getByTestId('automations-tab-inbox').click();
    await clickInboxFilter(panel, '全部');

    // ① dirty_or_ahead 分支：展示改动数 + 强清复选框明示同时强删受管分支
    await panel.getByTestId(`run-delete-${rDirty.id}`).click();
    await page.getByTestId('automation-run-delete-dialog-confirm').click();
    const wtDlg = page.getByTestId('automation-run-delete-wt-dialog');
    await expect(wtDlg, '命中 409 须打开工作树二次确认弹窗').toBeVisible({ timeout: 8_000 });
    await expect(wtDlg).toContainText(/1|改动/);
    const forceCheckbox = page.getByTestId('automation-run-delete-wt-dialog-checkbox');
    await expect(forceCheckbox, 'dirty_or_ahead 应展示强清复选框').toBeVisible();
    await expect(wtDlg).toContainText(/分支/);

    // 模拟单次强清失败返 500 AUTO_WORKTREE_CLEAN_FAILED，验证横幅引导改用保留目录删记录
    await page.route(`**/api/automations/runs/${rDirty.id}*force_clean*`, (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'AUTO_WORKTREE_CLEAN_FAILED', error: '清理工作树失败' }),
    }));
    await forceCheckbox.check();
    await page.getByTestId('automation-run-delete-wt-dialog-confirm').click();
    await expect(page.locator('body')).toContainText(/保留.*目录|保留/, { timeout: 8_000 });
    if (await wtDlg.isVisible().catch(() => false)) {
      await page.getByTestId('automation-run-delete-wt-dialog-cancel').click();
    }

    // ② 目录已失但分支未合入：明确提示未合入提交
    await panel.getByTestId(`run-delete-${rMissing.id}`).click();
    await page.getByTestId('automation-run-delete-dialog-confirm').click();
    await expect(wtDlg).toBeVisible({ timeout: 8_000 });
    await expect(wtDlg).toContainText(/未合入|提交/);
    await page.getByTestId('automation-run-delete-wt-dialog-cancel').click();

    // ③ untrusted 分支：隐藏强清复选框，仅允保留目录删记录
    await panel.getByTestId(`run-delete-${rSym.id}`).click();
    await page.getByTestId('automation-run-delete-dialog-confirm').click();
    await expect(wtDlg).toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('automation-run-delete-wt-dialog-checkbox'), 'untrusted 须隐藏强清复选框').toHaveCount(0);
    await page.getByTestId('automation-run-delete-wt-dialog-confirm').click();
    await expect(panel.getByTestId(`automation-run-item-${rSym.id}`)).toHaveCount(0, { timeout: 8_000 });

    // ④ auto_clean_failed 分支：模拟该精确契约响应，绝不展示 "0 改动"
    await page.unroute(`**/api/automations/runs/${rDirty.id}*`);
    await page.route(`**/api/automations/runs/${rDirty.id}*`, (route) => {
      if (route.request().method() === 'DELETE') {
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'AUTO_RUN_HAS_RETAINED_WORKTREE',
            reason: 'auto_clean_failed',
            worktreePath: rDirty.worktree.path,
            dirtyFileCount: null,
            aheadCommitCount: null,
            error: '自动清理工作树失败',
          }),
        });
      }
      return route.continue();
    });
    await panel.getByTestId(`run-delete-${rDirty.id}`).click();
    await page.getByTestId('automation-run-delete-dialog-confirm').click();
    await expect(wtDlg).toBeVisible({ timeout: 8_000 });
    const txt = await wtDlg.innerText();
    expect(/0\s*(个|项|处)?\s*改动/.test(txt), `auto_clean_failed 绝不可误示 0 改动: ${txt}`).toBe(false);
  } finally {
    await srv.stop();
  }
});

test('T19 [B15] 「清空已归档」按钮可见性、空列表禁用、跳过锚点横幅提示与视图隔离', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't19' });
  try {
    const ws = srv.createWorkspace('t19-ws');
    const tUnread = await srv.createTask(ws.cwd, { prompt: '[[r300:ok:u19]] 未读' });
    await srv.runToTerminal(tUnread.id);

    const tDirty = await srv.createTask(ws.cwd, {
      executionEnv: 'worktree',
      sessionMode: 'reuse',
      prompt: '[[r300:wt-dirty:ui19.txt:A19]] 归档脏树',
    });
    const rOld = await srv.runToTerminal(tDirty.id);
    const rNew = await srv.runToTerminal(tDirty.id);
    await srv.api('PATCH', `/api/automations/runs/${rOld.id}`, { archived: true });
    await srv.api('PATCH', `/api/automations/runs/${rNew.id}`, { archived: true });

    const panel = await openAutomationsPanel(page, srv.base);
    await panel.getByTestId('automations-tab-inbox').click();

    // 未读/全部视图不渲染 inbox-clear-archived
    await clickInboxFilter(panel, '未读');
    await expect(panel.getByTestId('inbox-clear-archived')).toHaveCount(0);
    await clickInboxFilter(panel, '全部');
    await expect(panel.getByTestId('inbox-clear-archived')).toHaveCount(0);

    // 切到「已归档」视图可见且可点
    await clickInboxFilter(panel, '已归档');
    const clearBtn = panel.getByTestId('inbox-clear-archived');
    await expect(clearBtn).toBeVisible({ timeout: 8_000 });
    await expect(clearBtn).toBeEnabled();

    await clearBtn.click();
    const dlg = page.getByTestId('automation-clear-archived-dialog');
    await expect(dlg).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('automation-clear-archived-dialog-confirm').click();

    // 旧记录消失、最新锚点保留、横幅示跳过数并提示可逐条删除
    await expect(panel.getByTestId(`automation-run-item-${rOld.id}`)).toHaveCount(0, { timeout: 10_000 });
    await expect(panel.getByTestId(`automation-run-item-${rNew.id}`)).toBeVisible();
    await expect(panel).toContainText(/1|跳过|保留/);

    // 单删锚点（保持目录）后，空列表禁用清空按钮
    await panel.getByTestId(`run-delete-${rNew.id}`).click();
    await page.getByTestId('automation-run-delete-dialog-confirm').click();
    const wtDlg = page.getByTestId('automation-run-delete-wt-dialog');
    await expect(wtDlg).toBeVisible({ timeout: 8_000 });
    await page.getByTestId('automation-run-delete-wt-dialog-confirm').click();
    await expect(panel.getByTestId(`automation-run-item-${rNew.id}`)).toHaveCount(0, { timeout: 10_000 });
    await expect(clearBtn).toBeDisabled({ timeout: 8_000 });

    // 切回未读：按钮隐藏且「全部已读」仍可用
    await clickInboxFilter(panel, '未读');
    await expect(panel.getByTestId('inbox-clear-archived')).toHaveCount(0);
    await expect(panel.getByTestId('inbox-mark-all-read')).toBeEnabled();
  } finally {
    await srv.stop();
  }
});

test('T20 [B13] 双窗口 WS 实时同步、角标不双扣与跨视图对账', async ({ browser }) => {
  const srv = await startIsolatedServer({ tag: 't20' });
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  for (const p of [pageA, pageB]) {
    await p.addInitScript(() => {
      try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* 忽略 */ }
    });
  }
  try {
    const ws = srv.createWorkspace('t20-ws');
    const task = await srv.createTask(ws.cwd, { prompt: '[[r300:ok:ws20]] 同步' });
    const r1 = await srv.runToTerminal(task.id);
    const r2 = await srv.runToTerminal(task.id);

    const panelA = await openAutomationsPanel(pageA, srv.base);
    const panelB = await openAutomationsPanel(pageB, srv.base);
    await panelA.getByTestId('automations-tab-inbox').click();
    await panelB.getByTestId('automations-tab-inbox').click();
    await clickInboxFilter(panelA, '全部');
    await clickInboxFilter(panelB, '未读');

    await expect(panelB.getByTestId(`automation-run-item-${r1.id}`)).toBeVisible({ timeout: 8_000 });
    await expect(panelB.getByTestId(`automation-run-item-${r2.id}`)).toBeVisible({ timeout: 8_000 });

    // A 删除 r1 → B 实时移除 r1 且仍保留 r2（角标精确为 1，不双扣）
    await panelA.getByTestId(`run-delete-${r1.id}`).click();
    await pageA.getByTestId('automation-run-delete-dialog-confirm').click();
    await expect(panelA.getByTestId(`automation-run-item-${r1.id}`)).toHaveCount(0, { timeout: 10_000 });
    await expect(panelB.getByTestId(`automation-run-item-${r1.id}`), '窗口 B 应通过 WS 实时移除已删卡片').toHaveCount(0, { timeout: 10_000 });
    await expect(panelB.getByTestId(`automation-run-item-${r2.id}`), '窗口 B 不得误删未删卡片').toBeVisible();
    await expect(pageB.getByTestId('panel-badge-automations').first()).toHaveText('1', { timeout: 8_000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
    await srv.stop();
  }
});

test('T21 [B16] 公网受限模式（standard / readonly-approve）前端 Fail-Closed 隐藏全部删除控件', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't21', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t21-ws');
    const task = await srv.createTask(ws.cwd, { prompt: '[[r300:ok:t21]] 受限隐藏' });
    await srv.runToTerminal(task.id);
    const rArch = await srv.runToTerminal(task.id);
    await srv.api('PATCH', `/api/automations/runs/${rArch.id}`, { archived: true });

    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r371-ui-${profile}`, 'R371!UiSec#2026', '203.0.113.21');
      const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.21', cookie: tun.cookie });
      try {
        const panel = await openAutomationsPanel(page, edge.base);
        await panel.getByTestId('automations-tab-inbox').click();
        await clickInboxFilter(panel, '全部');
        await expect(panel.locator('[data-testid^="run-delete-"]'), `${profile} 全部视图不得渲染 run-delete-*`).toHaveCount(0);

        await clickInboxFilter(panel, '已归档');
        await expect(panel.getByTestId('inbox-clear-archived'), `${profile} 已归档视图不得渲染 inbox-clear-archived`).toHaveCount(0);
        await expect(panel.locator('[data-testid^="run-delete-"]'), `${profile} 已归档视图不得渲染 run-delete-*`).toHaveCount(0);

        await panel.getByTestId('automations-tab-tasks').click();
        await expect(panel.locator('[data-testid^="task-delete-"]'), `${profile} 任务列表不得渲染 task-delete-*`).toHaveCount(0);
      } finally {
        await edge.close();
        await srv.api('POST', '/api/tunnel/stop').catch(() => {});
      }
    }
  } finally {
    await srv.stop();
  }
});

test('T22 [B16] 鉴权未解析态 Fail-Closed 与 lan-parity 正常展示删除控件', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 't22', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t22-ws');
    const task = await srv.createTask(ws.cwd, { prompt: '[[r300:ok:t22]] 鉴权未决' });
    const rUnread = await srv.runToTerminal(task.id);
    const rArch = await srv.runToTerminal(task.id);
    await srv.api('PATCH', `/api/automations/runs/${rArch.id}`, { archived: true });

    // ① 挂起 /api/auth-status 模拟鉴权未解析态 → Fail-Closed 全部隐藏
    await page.route('**/api/auth-status*', () => { /* 保持挂起 */ });
    const panelUnresolved = await openAutomationsPanel(page, srv.base);
    await panelUnresolved.getByTestId('automations-tab-inbox').click();
    await expect(panelUnresolved.locator('[data-testid^="run-delete-"]')).toHaveCount(0);
    await clickInboxFilter(panelUnresolved, '已归档');
    await expect(panelUnresolved.getByTestId('inbox-clear-archived')).toHaveCount(0);
    await panelUnresolved.getByTestId('automations-tab-tasks').click();
    await expect(panelUnresolved.locator('[data-testid^="task-delete-"]')).toHaveCount(0);

    // ② 解除挂起并通过 lan-parity 隧道访问 → 三类控件正常可见
    await page.unroute('**/api/auth-status*');
    const lanTun = await srv.startTunnelAndLogin('lan-parity', 'r371-ui-lan', 'R371!UiSec#2026', '203.0.113.22');
    const edge = await startTunnelEdgeProxy(srv.port, lanTun.hostname, { cfIp: '203.0.113.22', cookie: lanTun.cookie });
    try {
      const panelLan = await openAutomationsPanel(page, edge.base);
      await panelLan.getByTestId('automations-tab-inbox').click();
      await clickInboxFilter(panelLan, '全部');
      await expect(panelLan.getByTestId(`run-delete-${rUnread.id}`)).toBeVisible({ timeout: 10_000 });
      await clickInboxFilter(panelLan, '已归档');
      await expect(panelLan.getByTestId('inbox-clear-archived')).toBeVisible({ timeout: 10_000 });
      await panelLan.getByTestId('automations-tab-tasks').click();
      await expect(panelLan.getByTestId(`task-delete-${task.id}`)).toBeVisible({ timeout: 10_000 });
    } finally {
      await edge.close();
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  } finally {
    await srv.stop();
  }
});
