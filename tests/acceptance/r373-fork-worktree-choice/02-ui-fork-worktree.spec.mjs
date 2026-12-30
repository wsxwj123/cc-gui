// r373-fork-worktree-choice Playwright 双引擎（Chromium/WebKit）纯黑盒 UI 验收测试（7 条：R373-U01 – R373-U07）
// 仅依据 .devflow/r373-fork-worktree-choice-接口.md，零内部模块导入。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  startIsolatedServer,
  startTunnelEdgeProxy,
  runGit,
  sleep,
  WORKTREE,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  attachStrictRuntimeGuards,
  bootApp,
  enableShowWorktreeProjects,
  openSessionRow,
  openSidebarForkMenuItem,
  messageForkButton,
  forkChoiceDialog,
  composerInput,
  registerTeardown,
  runTeardowns,
} from './helpers/ui-helpers.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

const test = base.extend({
  page: async ({ page }, use) => {
    const guards = attachStrictRuntimeGuards(page);
    await guards.installPromise;
    try {
      await use(page);
      await guards.assertClean('r373-ui');
    } finally {
      await page.close().catch(() => {});
      await runTeardowns(page);
    }
  },
});

test.beforeAll(() => {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
});

const twoTurns = (label) => [
  { q: `${label} 首问`, a: `${label}_ANSWER_1` },
  { q: `${label} 次问`, a: `${label}_ANSWER_2` },
];

test('R373-U01 [清单#17] 双入口弹窗、默认原位、零原生 select、IME 合成不误提交与 Esc 不中止运行中会话', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u01' });
  const releaseFile = path.join(srv.ctl, 'u01-release.flag');
  const srvHold = await startIsolatedServer({ tag: 'ui-u01-hold', holdReleaseFile: releaseFile });
  registerTeardown(page, () => Promise.all([srv.stop(), srvHold.stop()]));
  {
    const ws = srvHold.createWorkspace('u01-git', { initGit: true, withCommit: true, trusted: true });
    const sess = srvHold.seedSession(ws, { title: 'U01 双入口会话', turns: twoTurns('U01') });

    await bootApp(page, { baseURL: srvHold.base });
    await openSessionRow(page, ws.name, sess.title);

    // 1) 侧栏菜单入口打开「选择分叉方式」弹窗
    const { forkItem } = await openSidebarForkMenuItem(page, ws.name, sess.title);
    await forkItem.click();
    const dlg1 = forkChoiceDialog(page);
    await expect(dlg1, '有效 Git 仓库侧栏分支应弹出「选择分叉方式」对话框').toBeVisible({ timeout: 10_000 });
    await expect(dlg1.locator('select'), '弹窗严禁使用原生 <select>').toHaveCount(0);
    await expect(dlg1.getByRole('radio', { name: /原位分叉/ }).first(), '默认应选中「原位分叉」').toBeChecked();

    // 切至独立分支并展开自定义名称，IME 合成 Enter 不误提交
    const wtRadio = dlg1.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first();
    await wtRadio.click();
    await expect(wtRadio).toBeChecked();
    const nameInput = dlg1.locator('input[type="text"], input[placeholder*="名称"], input[placeholder*="分支"]').first();
    if (!(await nameInput.isVisible().catch(() => false))) {
      const expandBtn = dlg1.getByRole('button', { name: /自定义名称|高级|分支名称/ }).first();
      if (await expandBtn.isVisible().catch(() => false)) await expandBtn.click();
    }
    await expect(nameInput, '独立分支选项下应可输入自定义名称').toBeVisible({ timeout: 8_000 });
    await nameInput.fill('u01-ime-test');
    await nameInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'fencha' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '分叉' }));
    });
    await page.waitForTimeout(200);
    await expect(dlg1, 'IME 合成回车不得误提交关闭弹窗').toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dlg1).toBeHidden({ timeout: 8_000 });

    // 2) 运行中会话经消息底栏分叉入口打开弹窗，按 Esc 仅关弹窗且不中止会话
    const input = composerInput(page);
    await input.fill('R373_HOLD');
    await input.press('Enter');
    const stopBtn = page.getByRole('button', { name: /停止|中止/ }).first();
    await expect(stopBtn, '会话进入运行态应显示停止按钮').toBeVisible({ timeout: 10_000 });

    await messageForkButton(page).click();
    const dlg2 = forkChoiceDialog(page);
    await expect(dlg2, '运行中消息分叉仍应打开「选择分叉方式」弹窗').toBeVisible({ timeout: 10_000 });
    await expect(dlg2, '弹窗内应提示进行中的回合不会带入或原会话不会停止').toContainText(/不会带入|不会停止|正在运行/);
    await page.keyboard.press('Escape');
    await expect(dlg2).toBeHidden({ timeout: 8_000 });
    await expect(stopBtn, '按 Esc 关闭分叉弹窗绝不得中止正在生成的会话').toBeVisible();

    fs.writeFileSync(releaseFile, 'release');
    await expect(page.getByText('R373_HOLD_RELEASED').first()).toBeVisible({ timeout: 15_000 });
  }
});

test('R373-U02 [清单#2,#4,#17] 切独立分支提交打开新会话、顶栏呈现独立分支状态与收尾入口并继续对话', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u02' });
  registerTeardown(page, () => srv.stop());
  const ws = srv.createWorkspace('u02-wt', { initGit: true, withCommit: true, trusted: true });
  const sess = srv.seedSession(ws, { title: 'U02 主线会话', turns: twoTurns('U02') });

  await bootApp(page, { baseURL: srv.base });
  await openSessionRow(page, ws.name, sess.title);

  const { forkItem } = await openSidebarForkMenuItem(page, ws.name, sess.title);
  await forkItem.click();
  const dlg = forkChoiceDialog(page);
  await expect(dlg).toBeVisible({ timeout: 10_000 });

  await dlg.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first().click();
  const expandBtn = dlg.getByRole('button', { name: /自定义名称|分支名称/ }).first();
  if (await expandBtn.isVisible().catch(() => false)) await expandBtn.click();
  const nameInput = dlg.locator('input[type="text"], input[placeholder*="名称"], input[placeholder*="分支"]').first();
  await expect(nameInput).toBeVisible({ timeout: 8_000 });
  await nameInput.fill('ui-branch-01');

  await dlg.getByRole('button', { name: /确定|分叉|创建/ }).last().click();
  await expect(dlg).toBeHidden({ timeout: 15_000 });

  // 自动打开新会话且顶栏展示独立分支标识
  await expect(page.locator('[data-cgui="topbar"], header').first()).toContainText(/gui\/ui-branch-01|ui-branch-01/, { timeout: 15_000 });

  // 继续发消息收到假 CLI 回复，验证工作目录为新工作树
  const input = composerInput(page);
  await input.fill('U02 新分支续聊');
  await input.press('Enter');
  await expect(page.getByText(/R373_FAKE_REPLY.*ui-branch-01/).first()).toBeVisible({ timeout: 15_000 });
});

test('R373-U03 [清单#10] 非 Git 目录免弹窗直接原位分叉且运行中照常弹出确认框', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u03' });
  const releaseFile = path.join(srv.ctl, 'u03-release.flag');
  const srvHold = await startIsolatedServer({ tag: 'ui-u03-hold', holdReleaseFile: releaseFile });
  registerTeardown(page, () => Promise.all([srv.stop(), srvHold.stop()]));
  {
    const plain = srvHold.createWorkspace('u03-plain', { initGit: false, trusted: true });
    const sess = srvHold.seedSession(plain, { title: 'U03 非Git会话', turns: twoTurns('U03') });

    await bootApp(page, { baseURL: srvHold.base });
    await openSessionRow(page, plain.name, sess.title);

    // 1) 空闲态：直接原位分叉，不弹「选择分叉方式」
    const forkReq = page.waitForRequest((req) => req.method() === 'POST' && req.url().includes('/api/fork'));
    const { forkItem } = await openSidebarForkMenuItem(page, plain.name, sess.title);
    await forkItem.click();
    await forkReq;
    await expect(forkChoiceDialog(page)).toHaveCount(0);

    // 2) 切回原会话并进入运行态：再次点击分叉，应弹出运行中确认框而非「选择分叉方式」
    await openSessionRow(page, plain.name, sess.title);
    const input = composerInput(page);
    await input.fill('R373_HOLD');
    await input.press('Enter');
    await expect(page.getByRole('button', { name: /停止|中止/ }).first()).toBeVisible({ timeout: 10_000 });

    await messageForkButton(page).click();
    const runConfirm = page.getByRole('dialog').first();
    await expect(runConfirm, '非 Git 目录运行中分叉应弹出运行中确认框').toBeVisible({ timeout: 8_000 });
    await expect(runConfirm).not.toContainText(/分叉到独立分支/);
    await page.keyboard.press('Escape');

    fs.writeFileSync(releaseFile, 'release');
    await expect(page.getByText('R373_HOLD_RELEASED').first()).toBeVisible({ timeout: 15_000 });
  }
});

test('R373-U04 [清单#9,#12] 未提交改动透明提示与无提交空仓/已移除工作树置灰说明', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u04' });
  registerTeardown(page, () => srv.stop());
  {
    // 1) 脏工作区：显示 dirtyFileCount 并提示不会带入
    const dirtyWs = srv.createWorkspace('u04-dirty', { initGit: true, withCommit: true, trusted: true });
    fs.writeFileSync(path.join(dirtyWs.cwd, 'wip-1.txt'), 'a');
    fs.writeFileSync(path.join(dirtyWs.cwd, 'wip-2.txt'), 'b');
    const dirtySess = srv.seedSession(dirtyWs, { title: 'U04 脏仓库', turns: twoTurns('U04D') });

    // 2) 无提交空仓
    const emptyWs = srv.createWorkspace('u04-empty', { initGit: true, withCommit: false, trusted: true });
    const emptySess = srv.seedSession(emptyWs, { title: 'U04 空仓库', turns: twoTurns('U04E') });

    // 3) 已移除工作树（先保留目录以便冷启动列出并打开会话，再在点击分叉前外部移除目录）
    const goneMain = srv.createWorkspace('u04-main', { initGit: true, withCommit: true, trusted: true });
    const goneWtDir = path.join(`${goneMain.cwd}-worktrees`, 'u04-gone');
    runGit(goneMain.cwd, ['worktree', 'add', '-q', '-b', 'gui/u04-gone', goneWtDir]);
    const goneProj = srv.registerExistingDir(goneWtDir, { trusted: true });
    const goneSess = srv.seedSession(goneProj, { title: 'U04 残树', turns: twoTurns('U04G') });

    await bootApp(page, { baseURL: srv.base });

    await openSessionRow(page, dirtyWs.name, dirtySess.title);
    await messageForkButton(page).click();
    const dlgDirty = forkChoiceDialog(page);
    await expect(dlgDirty).toBeVisible({ timeout: 10_000 });
    await expect(dlgDirty, '应明确提示 2 处未提交改动且不会带入').toContainText(/2/);
    await expect(dlgDirty).toContainText(/未提交|不会带入|不变/);
    await page.keyboard.press('Escape');

    await openSessionRow(page, emptyWs.name, emptySess.title);
    await messageForkButton(page).click();
    const dlgEmpty = forkChoiceDialog(page);
    await expect(dlgEmpty).toBeVisible({ timeout: 10_000 });
    await expect(dlgEmpty.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first()).toBeDisabled();
    await expect(dlgEmpty).toContainText(/提交|HEAD|空/);
    await page.keyboard.press('Escape');

    await enableShowWorktreeProjects(page);
    await openSessionRow(page, goneProj.name, goneSess.title);
    allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 400/i);
    fs.rmSync(goneWtDir, { recursive: true, force: true });
    await messageForkButton(page).click();
    const dlgGone = forkChoiceDialog(page);
    await expect(dlgGone).toBeVisible({ timeout: 10_000 });
    await expect(dlgGone.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first()).toBeDisabled();
    await expect(dlgGone).toContainText(/移除|不存在|清理/);
    await page.keyboard.press('Escape');
  }
});

test('R373-U05 [清单#11] 未信任仓库就地「信任此工作区」单步解锁与外部未直信树操作指引不循环', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u05' });
  registerTeardown(page, () => srv.stop());
  {
    // 1) 未信任普通主仓（支持原地信任）
    const untrusted = srv.createWorkspace('u05-untrust', { initGit: true, withCommit: true, trusted: false });
    const uSess = srv.seedSession(untrusted, { title: 'U05 未信任主仓', turns: twoTurns('U05U') });

    // 2) 主仓已信任但外部工作树未直信
    const main = srv.createWorkspace('u05-main', { initGit: true, withCommit: true, trusted: true });
    const extWt = path.join(srv.wsRoot, 'u05-ext-wt');
    runGit(main.cwd, ['worktree', 'add', '-q', '-b', 'ext/u05-wt', extWt]);
    const extProj = srv.registerExistingDir(extWt, { trusted: false });
    const extSess = srv.seedSession(extProj, { title: 'U05 外部未直信', turns: twoTurns('U05X') });

    await bootApp(page, { baseURL: srv.base });

    await openSessionRow(page, untrusted.name, uSess.title);
    await messageForkButton(page).click();
    const dlg1 = forkChoiceDialog(page);
    await expect(dlg1).toBeVisible({ timeout: 10_000 });
    const trustBtn = dlg1.getByRole('button', { name: /信任此工作区|信任工作区/ }).first();
    await expect(trustBtn, '支持原地信任场景应展示就地信任按钮').toBeVisible({ timeout: 8_000 });
    await trustBtn.click();
    const trustConfirmDlg = page.getByRole('dialog').filter({ hasText: /信任此工作区/ }).first();
    await expect(trustConfirmDlg, '点击后应弹出工作区信任确认对话框').toBeVisible({ timeout: 8_000 });
    await trustConfirmDlg.getByRole('button', { name: /^信任$/ }).click();
    await expect(dlg1.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first(), '信任完成后应原地重探并解锁独立分支选项').toBeEnabled({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // 外部未直信树：展示清晰指引且不陷入重复弹框循环
    await enableShowWorktreeProjects(page);
    await openSessionRow(page, extProj.name, extSess.title);
    await messageForkButton(page).click();
    const dlg2 = forkChoiceDialog(page);
    await expect(dlg2).toBeVisible({ timeout: 10_000 });
    await expect(dlg2).toContainText(/信任/);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    await expect(forkChoiceDialog(page), '关闭弹窗后不得循环再弹').toHaveCount(0);
  }
});

test('R373-U06 [清单#12,#16] 探测失败/超时降级弹窗、「重新检测」防连点与并发切会话仅最后一次生效', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u06' });
  registerTeardown(page, () => srv.stop());
  {
    const wsA = srv.createWorkspace('u06-a', { initGit: true, withCommit: true, trusted: true });
    const sessA = srv.seedSession(wsA, { title: 'U06 会话甲', turns: twoTurns('U06A') });
    const wsB = srv.createWorkspace('u06-b', { initGit: true, withCommit: true, trusted: true });
    const sessB = srv.seedSession(wsB, { title: 'U06 会话乙', turns: twoTurns('U06B') });

    let failOnce = true;
    let probeHits = 0;
    await page.route('**/api/worktree/session-summary*', async (route) => {
      const url = route.request().url();
      if (!url.includes('forFork=1')) return route.continue();
      probeHits += 1;
      if (failOnce) {
        failOnce = false;
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, code: 'WORKSPACE_TIMEOUT', error: '检测超时' }),
        });
      }
      if (url.includes(encodeURIComponent(wsA.cwd))) {
        await sleep(600);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            isGitRepo: true,
            isWorktree: false,
            canForkWorktree: false,
            forkWorktreeDisabledReason: 'no_head',
            hasHead: false,
            dirtyFileCount: null,
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          isGitRepo: true,
          isWorktree: false,
          canForkWorktree: true,
          forkWorktreeDisabledReason: null,
          hasHead: true,
          dirtyFileCount: null, // 超时降级为 null 仍不阻塞打开
        }),
      });
    });

    allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 500/i);
    await bootApp(page, { baseURL: srv.base });
    await openSessionRow(page, wsA.name, sessA.title);

    // 1) 首次探测失败 → 降级弹窗置灰 Worktree 项，提供防连点「重新检测」
    await messageForkButton(page).click();
    const dlg = forkChoiceDialog(page);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first()).toBeDisabled();
    const retryBtn = dlg.getByRole('button', { name: /重新检测/ }).first();
    await expect(retryBtn).toBeVisible();

    const hitsBeforeRetry = probeHits;
    await retryBtn.click();
    await retryBtn.click().catch(() => {});
    await sleep(150);
    expect(probeHits - hitsBeforeRetry, '连点「重新检测」应防重复触发').toBe(1);
    await page.keyboard.press('Escape');

    // 2) 并发切会话：甲响应慢且 disabled、乙响应快且 enabled → 最终以乙为准
    const { forkItem: forkA } = await openSidebarForkMenuItem(page, wsA.name, sessA.title);
    await forkA.click();
    await openSessionRow(page, wsB.name, sessB.title);
    await messageForkButton(page).click();
    const dlgB = forkChoiceDialog(page);
    await expect(dlgB).toBeVisible({ timeout: 10_000 });
    await sleep(750);
    await expect(dlgB.getByRole('radio', { name: /分叉到独立分支|Worktree/i }).first(), '过期甲响应不得覆写乙的可用状态').toBeEnabled();
  }
});

test('R373-U07 [清单#14] 公网受限与鉴权未就绪态禁用所有分叉入口且零探测/分叉请求', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-u07', enableFakeCloudflared: true });
  let edge = null;
  registerTeardown(page, async () => {
    if (edge) await edge.close().catch(() => {});
    await srv.stop();
  });
  {
    const ws = srv.createWorkspace('u07-tunnel', { initGit: true, withCommit: true, trusted: true });
    const sess = srv.seedSession(ws, { title: 'U07 受限会话', turns: twoTurns('U07') });
    const tun = await srv.startTunnelAndLogin('standard', 'r373-ui-gate', 'R373!UiGate#2026', '203.0.113.88');
    edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.88', cookie: tun.cookie });

    let forkCalls = 0;
    let probeCalls = 0;
    page.on('request', (req) => {
      if (req.url().includes('/api/fork')) forkCalls += 1;
      if (req.url().includes('forFork=1')) probeCalls += 1;
    });

    allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 403/i);
    await bootApp(page, { baseURL: edge.base });
    await openSessionRow(page, ws.name, sess.title);

    // 消息底栏分叉按钮应禁用
    const msgFork = messageForkButton(page);
    await expect(msgFork, '公网受限态消息分叉按钮须禁用').toBeDisabled({ timeout: 10_000 });

    // 侧栏菜单「分支会话」应禁用
    const { forkItem } = await openSidebarForkMenuItem(page, ws.name, sess.title);
    await expect(forkItem, '公网受限态侧栏分支入口须禁用').toBeDisabled({ timeout: 8_000 });
    await page.keyboard.press('Escape');

    expect(probeCalls, '公网受限态不得发起 forFork=1 探测请求').toBe(0);
    expect(forkCalls, '公网受限态不得发起 POST /api/fork 请求').toBe(0);
  }
});
