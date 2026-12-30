import { test, expect } from '@playwright/test';
import { startIsolatedServer, bootHome, pickHomeWorkspace } from './helpers/harness.mjs';

test.describe('r367 首页底部运行模式胶囊动态分支名（P1-HOME-BRANCH-LABEL-01）', () => {
  let srv;
  let wsMaster;
  let wsFeature;
  let wsLongBranch;
  let wsDetached;
  let wsPlain;
  let wsWorktree;

  const LONG_BRANCH = 'feature/r367-very-long-branch-name-to-verify-truncation-in-home-bar';

  test.beforeAll(async () => {
    srv = await startIsolatedServer({ tag: 'r367' });
    wsMaster = await srv.createGitRepo('ws-master-repo', { branch: 'master' });
    wsFeature = await srv.createGitRepo('ws-feature-repo', { branch: 'feat/r367-demo' });
    wsLongBranch = await srv.createGitRepo('ws-long-branch-repo', { branch: LONG_BRANCH });
    wsDetached = await srv.createGitRepo('ws-detached-repo', { branch: 'main', detached: true });
    wsPlain = await srv.createPlainWorkspace('ws-plain-nogit');

    const wtRes = await srv.api('POST', '/api/worktree', { cwd: wsMaster.cwd, name: 'r367-linked-wt' });
    expect(wtRes.status, `创建隔离 Worktree 须成功: ${wtRes.text}`).toBe(200);
    wsWorktree = await srv.registerWorkspace(wtRes.json.path);
  });

  test.afterAll(async () => {
    await srv?.cleanup();
  });

  test('T01 [新行为] 首页胶囊动态显示当前 Git 分支名（master / feat/r367-demo），不再显示「本地直改」', async ({ page }) => {
    await bootHome(page, srv.base);

    await pickHomeWorkspace(page, wsMaster.name);
    const toggle = page.getByTestId('home-worktree-toggle').first();
    await expect(toggle).toBeVisible({ timeout: 8_000 });
    await expect(toggle).toContainText('master', { timeout: 8_000 });
    await expect(toggle).not.toContainText('本地直改');
    const masterTitle = (await toggle.getAttribute('title')) || '';
    expect(masterTitle).toContain('master');

    await pickHomeWorkspace(page, wsFeature.name);
    await expect(toggle).toContainText('feat/r367-demo', { timeout: 8_000 });
    await expect(toggle).not.toContainText('本地直改');
    const featTitle = (await toggle.getAttribute('title')) || '';
    expect(featTitle).toContain('feat/r367-demo');
  });

  test('T02 [新行为] 超长分支名安全截断不折行且悬停显示全名，分离 HEAD 优雅回退且不显示「本地直改」', async ({ page }) => {
    await bootHome(page, srv.base);

    await pickHomeWorkspace(page, wsLongBranch.name);
    const toggle = page.getByTestId('home-worktree-toggle').first();
    await expect(toggle).toBeVisible({ timeout: 8_000 });
    await expect(toggle).not.toContainText('本地直改', { timeout: 8_000 });
    await expect(toggle).toContainText('feature/r367', { timeout: 8_000 });
    const fullTitle = (await toggle.getAttribute('title')) || '';
    expect(fullTitle, '超长分支名悬停 title 必须包含完整分支名').toContain(LONG_BRANCH);
    const box = await toggle.boundingBox();
    expect(box, '胶囊应有有效边界框').toBeTruthy();
    expect(box.height, '超长分支名不得换行拉高胶囊（<=36px）').toBeLessThanOrEqual(36);
    expect(box.width, '超长分支名应被限宽截断不撑爆工具栏（<=240px）').toBeLessThanOrEqual(240);

    await pickHomeWorkspace(page, wsDetached.name);
    await expect(toggle).toBeVisible({ timeout: 8_000 });
    await expect(toggle, '分离 HEAD 应优雅回退为 HEAD 或当前分支提示').toHaveText(/HEAD|当前分支|分离/, {
      timeout: 8_000,
      useInnerText: true,
    });
    await expect(toggle, '分离 HEAD 不应显示「本地直改」').not.toContainText('本地直改', {
      timeout: 8_000,
      useInnerText: true,
    });
    const detachedText = (await toggle.innerText()).trim();
    expect(detachedText.length, '分离 HEAD 不应显示空文本').toBeGreaterThan(0);
  });

  test('T03 [新行为+回归] 轻选单切换「独立分支」与切回当前分支全程 Δy === 0 且胶囊正确联动', async ({ page }) => {
    await bootHome(page, srv.base);
    await pickHomeWorkspace(page, wsMaster.name);

    const toggle = page.getByTestId('home-worktree-toggle').first();
    const input = page.getByTestId('home-input').first();
    await expect(toggle).toContainText('master', { timeout: 8_000 });

    const beforeToggleBox = await toggle.boundingBox();
    const beforeInputBox = await input.boundingBox();

    await toggle.click();
    await page.getByTestId('home-wt-mode-worktree').first().click();
    await expect(toggle).toContainText('独立分支', { timeout: 6_000 });

    const midToggleBox = await toggle.boundingBox();
    const midInputBox = await input.boundingBox();
    expect(Math.abs(midToggleBox.y - beforeToggleBox.y), '切换独立分支后胶囊零纵移').toBeLessThanOrEqual(0.5);
    expect(Math.abs(midInputBox.y - beforeInputBox.y), '切换独立分支后输入框零纵移').toBeLessThanOrEqual(0.5);

    // 切回当前分支（同时验证选单里仍保留清晰本地选项可点击）
    await toggle.click();
    const localOpt = page.getByTestId('home-wt-mode-local').first();
    await expect(localOpt).toBeVisible({ timeout: 6_000 });
    await localOpt.click();
    await expect(toggle).toContainText('master', { timeout: 6_000 });
    await expect(toggle).not.toContainText('本地直改');

    const afterToggleBox = await toggle.boundingBox();
    expect(Math.abs(afterToggleBox.y - beforeToggleBox.y), '切回当前分支后胶囊零纵移').toBeLessThanOrEqual(0.5);
  });

  test('T04 [相邻回归] 非 Git 目录隐藏胶囊；已在 Worktree 中显示「已在独立分支」且禁用', async ({ page }) => {
    await bootHome(page, srv.base);

    await pickHomeWorkspace(page, wsPlain.name);
    const toggle = page.getByTestId('home-worktree-toggle').first();
    await expect(toggle).toBeHidden({ timeout: 8_000 });

    await pickHomeWorkspace(page, wsWorktree.name);
    await expect(toggle).toBeVisible({ timeout: 8_000 });
    await expect(toggle).toContainText('已在独立分支', { timeout: 8_000 });
    await expect(toggle).toBeDisabled();
  });
});
