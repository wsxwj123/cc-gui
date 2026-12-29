// r333 纯黑盒前端交互验收测试（Playwright Chromium：T18–T22）
// 覆盖：请求诊断面板（设置→环境/搜索跳转、筛选、展开脱敏骨架、导出无冒号 JSON、应用内确认清空）、
//       右侧 Subagent 监控折叠区（280px 窄宽 + 明暗主题）、
//       新建会话一键派生 Worktree（开关/IME/错误保输入/自动切入/防套娃）、
//       顶栏 Worktree 胶囊与收尾引导弹层（role=dialog/aria-controls/Esc 焦点回归/合并指引/安全清理）、
//       超长分支名 280px 窄窗与明暗主题无溢出。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import {
  WORKTREE,
  startUpstream,
  startIsolatedServer,
  activateProvider,
  sendOnce,
  httpPost,
  runGit,
  initGitRepo,
  pretrustDir,
  seedSession,
} from './lib.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    page._r333NativeDialogs = nativeDialogs;
    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
  },
});

test.beforeAll(() => {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
});

async function prepareApp(page, baseURL) {
  // 兼容 r327 首启开箱向导：经公开接口关闭隔离 HOME 的首启弹窗，防止遮挡 Worktree UI 交互
  await page.request.post(`${baseURL}/api/onboarding/dismiss`, {
    data: { mode: 'dismiss' },
  }).catch(() => {});
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch { /* 忽略 */ }
  });
  for (const api of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(api, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]').first()).toBeVisible({ timeout: 25_000 });
  for (const label of ['关闭指引', '跳过', '稍后', '知道了', '已知晓']) {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}

async function openSettingsEnv(page, { viaSearch = false } = {}) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first()
      .or(page.getByTestId('sidebar-footer').getByRole('button', { name: /设置/ }).first());
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    }
    await expect(searchBox).toBeVisible({ timeout: 12_000 });
  }
  if (viaSearch) {
    await searchBox.fill('请求追踪');
    const hit = page.getByRole('button', { name: /请求追踪|诊断追踪|环境与进程/ }).first();
    if (await hit.isVisible().catch(() => false)) {
      await hit.click();
      return;
    }
    await searchBox.fill('');
  }
  const envTab = page.getByTestId('settings-tab-runtime').first()
    .or(page.getByRole('tab', { name: /^环境(与进程)?$/ }))
    .or(page.locator('button').filter({ hasText: /^环境(与进程)?$/ }))
    .first();
  await expect(envTab, '设置面板应包含「环境与进程」页签').toBeVisible({ timeout: 10_000 });
  await envTab.click();
}

async function openMonitorPanel(page) {
  const monitor = page.locator('[data-cgui="agent-monitor"]');
  if (await monitor.isVisible().catch(() => false)) return monitor;
  const quickBtn = page.getByTestId('quick-panel-monitor');
  if (await quickBtn.isVisible().catch(() => false)) {
    await quickBtn.click();
  } else {
    const moreBtn = page.getByTestId('quick-panels-more');
    if (await moreBtn.isVisible().catch(() => false)) {
      await moreBtn.click();
      await page.getByTestId('more-panel-monitor').click();
    } else {
      await page.locator('[data-cgui="panel-dock"] button', { hasText: /监控|Subagent/ }).first().click();
    }
  }
  await expect(monitor).toBeVisible({ timeout: 10_000 });
  return monitor;
}

async function switchAppearanceMode(page, modeLabel) {
  const themeBtn = page.locator('[data-cgui="theme-btn"]').first();
  await expect(themeBtn, '顶栏应有外观切换按钮').toBeVisible({ timeout: 10_000 });
  await themeBtn.click();
  const modeBtn = page.getByRole('button', { name: modeLabel, exact: true }).first();
  await expect(modeBtn, `外观菜单应含「${modeLabel}」选项`).toBeVisible({ timeout: 8_000 });
  await modeBtn.click();
  await themeBtn.click().catch(() => {});
  await page.waitForTimeout(150);
}

async function enableShowWorktreeProjects(page) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first()
      .or(page.getByTestId('sidebar-footer').getByRole('button', { name: /设置/ }).first());
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    }
    await expect(searchBox).toBeVisible({ timeout: 12_000 });
  }
  // r352 契约：隔离工作树显示开关收纳在设置「Hooks 与 Git」独立分支策略卡（同时兼容旧「会话」页）
  const targetTab = page.getByTestId('settings-tab-hooks_git').first()
    .or(page.locator('button').filter({ hasText: /^Hooks 与 Git$/ }).first())
    .or(page.getByRole('tab', { name: /^会话$/ }))
    .first();
  await expect(targetTab, '设置面板应包含「Hooks 与 Git」分类').toBeVisible({ timeout: 10_000 });
  await targetTab.click();

  const row = page.locator('label, div').filter({ hasText: /显示隔离|隔离工作树|worktree\s*工作区/i })
    .filter({ has: page.locator('button[role="switch"], input[type="checkbox"], button') }).last();
  const toggle = row.locator('button[role="switch"], input[type="checkbox"], button').first();
  await expect(toggle, '设置「Hooks 与 Git」应包含显示隔离工作树目录开关').toBeVisible({ timeout: 10_000 });
  const isOn = await toggle.evaluate((el) => (
    el.matches('input')
      ? el.checked
      : (el.getAttribute('aria-checked') === 'true' || /已开启/.test(el.textContent || ''))
  ));
  if (!isOn) {
    await toggle.click();
    await page.waitForTimeout(150);
  }
  await page.keyboard.press('Escape');
  await expect(searchBox).toBeHidden({ timeout: 8_000 });
}

async function openSeedSession(page, projectKeyword, sessionKeyword) {
  const targetRow = page.locator('[data-cgui="session-row"]').filter({ hasText: sessionKeyword }).first();
  if (!(await targetRow.isVisible().catch(() => false))) {
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: projectKeyword }).first();
    if (await projRow.isVisible().catch(() => false)) {
      await projRow.click();
    }
  }
  await expect(targetRow, `侧栏应展示会话「${sessionKeyword}」`).toBeVisible({ timeout: 15_000 });
  await targetRow.click();
}

async function seedProxyTraffic(srv, up) {
  const SECRET_KEY = 'sk-r333-ui-secret-key-ABCDEF123456';
  const SECRET_PROMPT = 'UI_PRIVATE_PROMPT_NEVER_SHOW_999';
  const oa = await activateProvider(srv, {
    name: 'UI-OpenAI-Trace',
    type: 'openai',
    baseURL: `${up.baseURL}/v1`,
    apiKey: SECRET_KEY,
    models: ['oa-ui-model'],
  });
  up.set((_req, res) => sendOnce(res, 200, JSON.stringify({
    id: 'ui_oa_1',
    choices: [{ index: 0, message: { role: 'assistant', content: 'UI_SECRET_REPLY_888' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 800, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 400 } },
  })));
  await httpPost(oa.proxyPort, {
    body: { model: 'claude-sonnet-4-6', max_tokens: 512, stream: false, messages: [{ role: 'user', content: SECRET_PROMPT }] },
  });

  const an = await activateProvider(srv, {
    name: 'UI-Anthropic-Err',
    type: 'anthropic',
    baseURL: up.baseURL,
    apiKey: 'sk-ant-r333-ui-secret-9876543210ab',
    models: ['claude-sonnet-4-6'],
  });
  up.set((_req, res) => sendOnce(res, 401, JSON.stringify({
    type: 'error',
    error: { type: 'authentication_error', message: `invalid key ${SECRET_KEY} Authorization: Bearer SECRET_BEARER_UI` },
  })));
  await httpPost(an.proxyPort, {
    body: { model: 'claude-sonnet-4-6', max_tokens: 128, stream: false, messages: [{ role: 'user', content: 'err probe' }] },
  });

  return { SECRET_KEY, SECRET_PROMPT };
}

test('T18 [UI·请求诊断面板] 设置→环境展示/筛选/展开脱敏骨架、无冒号 JSON 导出与应用内确认清空', async ({ page }) => {
  const up = await startUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t18' });
  try {
    const { SECRET_KEY, SECRET_PROMPT } = await seedProxyTraffic(srv, up);
    await prepareApp(page, srv.baseURL);
    await openSettingsEnv(page, { viaSearch: true });

    const section = page.locator('section, div').filter({ hasText: /模型 API 请求诊断追踪/ }).filter({
      has: page.getByRole('button', { name: /导出脱敏 JSON/ }),
    }).last();
    await expect(section, '设置→环境页签应展示「模型 API 请求诊断追踪」区块').toBeVisible({ timeout: 12_000 });

    // 列表展示两条代理请求
    await expect(section.getByText('UI-OpenAI-Trace').first()).toBeVisible({ timeout: 10_000 });
    await expect(section.getByText('UI-Anthropic-Err').first()).toBeVisible({ timeout: 10_000 });

    // 协议筛选联动 + aria-pressed 无障碍属性
    const oaFilter = section.getByRole('button', { name: /^OpenAI$/i }).first();
    await expect(oaFilter).toBeVisible();
    await oaFilter.click();
    await expect(oaFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(section.getByText('UI-OpenAI-Trace').first()).toBeVisible();
    await expect(section.getByText('UI-Anthropic-Err')).toHaveCount(0);

    // 切回全部并点击展开记录详情（校验 aria-expanded）
    const allFilter = section.getByRole('button', { name: /^全部$/ }).first();
    await allFilter.click();
    await expect(section.getByText('UI-Anthropic-Err').first()).toBeVisible();

    const expandBtn = section.locator('button[aria-expanded]').first();
    await expect(expandBtn, '记录展开按钮须具 aria-expanded 属性').toBeVisible();
    await expandBtn.click();
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'true');

    // 展开详情中可见脱敏上游 URL / 槽位 / 骨架，绝不含密钥、授权头或正文
    const sectionText = await section.innerText();
    expect(sectionText).toMatch(/slot#1|127\.0\.0\.1|auth_invalid|骨架|耗时/);
    expect(sectionText).not.toContain(SECRET_KEY);
    expect(sectionText).not.toContain('SECRET_BEARER_UI');
    expect(sectionText).not.toContain(SECRET_PROMPT);
    expect(sectionText).not.toContain('UI_SECRET_REPLY_888');

    // 导出脱敏 JSON：捕获真实下载并校验无冒号文件名与零明文泄露
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      section.getByRole('button', { name: /导出脱敏 JSON/ }).click(),
    ]);
    const filename = download.suggestedFilename();
    expect(filename, '导出文件名须符合跨平台无冒号规范').toMatch(/^cc-gui-request-traces-\d{8}-\d{6}\.json$/);
    expect(filename.includes(':')).toBe(false);
    const dlPath = await download.path();
    const dlContent = fs.readFileSync(dlPath, 'utf8');
    const dlJson = JSON.parse(dlContent);
    expect(dlJson.schemaVersion).toBe(1);
    expect(dlJson.redacted).toBe(true);
    expect(dlContent).not.toContain(SECRET_KEY);
    expect(dlContent).not.toContain('SECRET_BEARER_UI');
    expect(dlContent).not.toContain(SECRET_PROMPT);

    // 清空：弹出应用内确认框（严禁原生 confirm），确认后展示空态说明
    await section.getByRole('button', { name: /^清空/ }).first().click();
    const confirmDialog = page.getByRole('dialog').or(page.getByRole('alertdialog')).last();
    await expect(confirmDialog, '清空应弹出应用内确认对话框').toBeVisible({ timeout: 8_000 });
    await confirmDialog.getByRole('button', { name: /确认清空|确认|确定/ }).first().click();
    await expect(section.getByText(/仅记录|暂无|空/).first()).toBeVisible({ timeout: 10_000 });
    expect(section.getByText('UI-OpenAI-Trace')).toHaveCount(0);
  } finally {
    await Promise.all([up.close(), srv.stop()]);
  }
});

test('T19 [UI·监控面板追踪折叠区] 默认折叠按需加载、280px 窄宽无横向溢出与明暗主题切换', async ({ page }) => {
  const up = await startUpstream();
  const srv = await startIsolatedServer({ tag: 'ui-t19' });
  try {
    await seedProxyTraffic(srv, up);
    const ws = initGitRepo(path.join(srv.workDir, 't19-workspace'));
    pretrustDir(srv.home, ws);
    seedSession(srv.home, ws, { title: 'T19_MONITOR_SESSION' });

    await prepareApp(page, srv.baseURL);
    await openSeedSession(page, 't19-workspace', 'T19_MONITOR_SESSION');

    const monitor = await openMonitorPanel(page);
    const toggleBtn = monitor.getByRole('button', { name: /模型 API 请求追踪/ }).first();
    await expect(toggleBtn, 'Subagent 监控面板底部应有「模型 API 请求追踪」折叠区').toBeVisible({ timeout: 10_000 });
    await expect(toggleBtn, '监控面板内请求追踪区默认应处于折叠态').toHaveAttribute('aria-expanded', 'false');

    // 展开后按需加载追踪记录
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(monitor.getByText('UI-OpenAI-Trace').first()).toBeVisible({ timeout: 10_000 });

    // 收窄至 280px，并在浅色/深色主题下断言零横向溢出与零 NaN
    await monitor.evaluate((el) => {
      const parent = el.parentElement;
      if (parent) {
        parent.style.width = '280px';
        parent.style.maxWidth = '280px';
      }
      el.style.width = '280px';
      el.style.maxWidth = '280px';
    });

    for (const mode of ['浅色', '深色']) {
      await switchAppearanceMode(page, mode);
      await expect(monitor.getByText('UI-OpenAI-Trace').first()).toBeVisible();
      const text = await monitor.innerText();
      expect(text).not.toMatch(/NaN|Infinity/);
      const overflow = await monitor.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow, `280px 窄监控面板(${mode}主题)不应横向溢出`).toBeLessThanOrEqual(2);
    }
  } finally {
    await Promise.all([up.close(), srv.stop()]);
  }
});

test('T20 [UI·新建会话隔离 Worktree 与防套娃] 工具栏开关、IME 防误提交、非法名错误保输入、自动建树发消息与防套娃禁用', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t20', fakeClaude: true });
  try {
    const repo = initGitRepo(path.join(srv.workDir, 't20-main-repo'));
    pretrustDir(srv.home, repo);
    seedSession(srv.home, repo, { title: 'T20_MAIN_SEED' });

    // 提前建好一个已有 Worktree 项目用于测试防套娃禁用
    const existingWt = await srv.api('POST', '/api/worktree', { cwd: repo, name: 't20-existing-wt' });
    expect(existingWt.status).toBe(200);
    seedSession(srv.home, existingWt.json.path, { title: 'T20_EXISTING_WT_SEED', gitBranch: 'gui/t20-existing-wt' });

    await prepareApp(page, srv.baseURL);

    // 1) 在主仓新建会话首页：找到运行模式轻选单（r352 契约：「本地直改 / 独立分支」）并切换独立分支 + 展开自定义分支名折叠区
    await openSeedSession(page, 't20-main-repo', 'T20_MAIN_SEED');
    await page.locator('[data-testid="sidebar-new-session"]').or(page.getByRole('button', { name: /新建对话|新建会话/ })).first().click();

    const wtToggle = page.getByTestId('home-worktree-toggle').first()
      .or(page.getByRole('button', { name: /本地直改|独立分支|隔离 Worktree/ }).first());
    await expect(wtToggle, '新建会话首页工具栏应提供运行模式轻选单按钮').toBeVisible({ timeout: 10_000 });
    await wtToggle.click();
    const isoOpt = page.locator('[role="menuitem"], [role="option"], [role="dialog"] button').filter({ hasText: /独立分支/ }).first();
    if (await isoOpt.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await isoOpt.click();
      await wtToggle.click();
      const advToggle = page.getByRole('button', { name: /自定义分支名|起点分支/ }).first();
      if (await advToggle.isVisible({ timeout: 1_500 }).catch(() => false)) await advToggle.click();
    }

    // 找到自定义分支/工作树名输入框并验证 IME 组字期间按 Enter 不误提交
    const nameInput = page.locator('[data-testid="home-worktree-name-input"], input[placeholder*="分支"], input[placeholder*="Worktree"], input[placeholder*="工作树"]').first();
    await expect(nameInput, '展开折叠区后应出现可选自定义分支名输入框').toBeVisible({ timeout: 8_000 });

    const homeInput = page.locator('[data-cgui="home-input"]').or(page.locator('textarea')).first();
    const draftMsg = 'T20_KEEP_MY_DRAFT_TEXT_888';
    await homeInput.fill(draftMsg);

    await nameInput.click();
    await nameInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'ceshi' }));
      el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', isComposing: true, keyCode: 229 }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测试' }));
    });
    await page.waitForTimeout(250);
    // 组字期间按 Enter 不得触发发送（输入框文本仍在首页）
    await expect(homeInput).toHaveValue(draftMsg);

    // 2) 输入非法保留设备名 CON 并发送 → 应用内报错且完整保留用户输入文本
    await nameInput.fill('CON');
    const sendBtn = page.locator('[data-testid="home-send"]').or(page.getByRole('button', { name: /发送/ })).first();
    await sendBtn.click();
    await expect(page.getByRole('alert').or(page.locator('[aria-live]')).filter({ hasText: /名称|非法|保留|失败|Worktree/ }).first())
      .toBeVisible({ timeout: 10_000 });
    await expect(homeInput, '创建 Worktree 失败后必须完整保留用户输入文本不丢失').toHaveValue(draftMsg);

    // 3) 清空名称改走自动命名 → 成功派生独立 Worktree 并切入新会话发出首条消息
    await nameInput.fill('');
    await sendBtn.click();
    await expect(page.getByText(/R333_FAKE_REPLY/).first()).toBeVisible({ timeout: 20_000 });

    // 新建的活跃 Worktree 会话在侧栏可见并带分支徽标
    await expect(page.locator('[data-cgui="session-row"]').filter({ hasText: /gui\/wt-|T20_KEEP_MY_DRAFT_TEXT_888/ }).first())
      .toBeVisible({ timeout: 10_000 });

    // 4) 防套娃：打开工作区列表显示隔离工作树后切至已有 Worktree 项目新建会话首页 → 禁止重复隔离（禁用或隐藏模式控件）
    await enableShowWorktreeProjects(page);
    await openSeedSession(page, 't20-existing-wt', 'T20_EXISTING_WT_SEED');
    await page.locator('[data-testid="sidebar-new-session"]').or(page.getByRole('button', { name: /新建对话|新建会话/ })).first().click();
    const disabledToggle = page.getByTestId('home-worktree-toggle').first()
      .or(page.getByRole('button', { name: /本地直改|独立分支|隔离 Worktree/ }).first());
    if (await disabledToggle.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await expect(disabledToggle, '当前工作区已是独立 Worktree 时模式控件须禁用防套娃').toBeDisabled({ timeout: 8_000 });
    }
  } finally {
    await srv.stop();
  }
});

test('T21 [UI·顶栏 Worktree 胶囊与收尾弹层] 分支徽标、role=dialog/aria-controls、Esc 焦点回归、合并指引与脏树二次确认安全清理', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t21' });
  try {
    const repo = initGitRepo(path.join(srv.workDir, 't21-repo'));
    pretrustDir(srv.home, repo);

    const wt = await srv.api('POST', '/api/worktree', { cwd: repo, name: 't21-capsule' });
    expect(wt.status).toBe(200);
    const wtPath = wt.json.path;

    // 构造 1 领先提交 + 1 未提交修改文件
    fs.writeFileSync(path.join(wtPath, 'feature.txt'), 'committed change\n');
    runGit(wtPath, ['add', 'feature.txt']);
    runGit(wtPath, ['commit', '-q', '-m', 't21 feature commit']);
    fs.writeFileSync(path.join(wtPath, 'wip-dirty.txt'), 'uncommitted file\n');

    seedSession(srv.home, wtPath, { title: 'T21_WORKTREE_SESSION', gitBranch: 'gui/t21-capsule' });

    await prepareApp(page, srv.baseURL);
    await enableShowWorktreeProjects(page);

    // 1) 侧栏会话行展示分支徽标
    const projRow = page.locator('[data-cgui="project-row"]').filter({ hasText: 't21-capsule' }).first();
    if (await projRow.isVisible().catch(() => false)) await projRow.click();
    const wtRow = page.locator('[data-cgui="session-row"]').filter({ hasText: 'T21_WORKTREE_SESSION' }).first();
    await expect(wtRow, '开启显示 Worktree 后侧栏应展示历史 Worktree 会话').toBeVisible({ timeout: 15_000 });
    await expect(wtRow.getByText(/t21-capsule|gui\/t21-capsule/).first(), '侧栏 Worktree 会话行应展示紧凑分支徽标').toBeVisible({ timeout: 8_000 });
    await wtRow.click();

    // 2) 会话顶栏显示可点击 Worktree 分支胶囊（带 aria-haspopup="dialog" 与 aria-controls）
    const capsule = page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /t21-capsule/ }).first();
    await expect(capsule, '顶栏应展示具 dialog 语义的 Worktree 分支胶囊').toBeVisible({ timeout: 12_000 });
    const controlsId = await capsule.getAttribute('aria-controls');
    expect(controlsId, '胶囊按钮应声明 aria-controls 关联弹层').toBeTruthy();

    await capsule.click();
    await expect(capsule).toHaveAttribute('aria-expanded', 'true');
    const dialog = page.locator(`#${controlsId}`).or(page.getByRole('dialog')).first();
    await expect(dialog, '点击胶囊应打开具 role="dialog" 的收尾引导弹层').toBeVisible({ timeout: 10_000 });
    await expect(dialog).toHaveAttribute('role', 'dialog');

    // 3) 弹层展示状态对比、合并指引与纯本地 Git 命令（严禁 git push）
    const dialogText = await dialog.innerText();
    expect(dialogText).toMatch(/合并指引|合并/);
    expect(dialogText).toMatch(/git\s+-C/);
    expect(dialogText).not.toMatch(/\bgit\s+push\b/i);

    // 4) 按 Escape 关闭弹层且焦点回归胶囊按钮
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 8_000 });
    await expect(capsule, '关闭弹层后焦点应回归顶栏胶囊按钮').toBeFocused();

    // 5) 重新打开并点击「安全清理」→ 应用内危险确认框（标明未提交数量、默认不删分支），取消保留，确认后清理离场
    await capsule.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /安全清理/ }).first().click();

    const dangerConfirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(dangerConfirm, '安全清理必须弹出应用内危险确认对话框').toBeVisible({ timeout: 8_000 });
    const confirmText = await dangerConfirm.innerText();
    expect(confirmText, '脏树清理确认框须醒目标明未提交文件数量与不可恢复风险').toMatch(/1|未提交|不可恢复/);

    const delBranchChk = dangerConfirm.getByRole('checkbox').first();
    if (await delBranchChk.isVisible().catch(() => false)) {
      await expect(delBranchChk, '清理默认应保留分支（复选框默认未勾选）').not.toBeChecked();
    }

    // 取消时不删除目录
    await dangerConfirm.getByRole('button', { name: /取消/ }).first().click();
    expect(fs.existsSync(wtPath), '取消确认后绝不得删除 Worktree 目录').toBe(true);

    // 再次点击并确认清理 → 磁盘目录删除且分支默认保留
    await dialog.getByRole('button', { name: /安全清理/ }).first().click();
    const dangerConfirm2 = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(dangerConfirm2).toBeVisible();
    await dangerConfirm2.getByRole('button', { name: /确认清理|确认删除|继续清理|确认/ }).first().click();

    await expect.poll(() => fs.existsSync(wtPath), { timeout: 12_000 }).toBe(false);
    expect(runGit(repo, ['branch', '--list', 'gui/t21-capsule']).stdout).toContain('gui/t21-capsule');
  } finally {
    await srv.stop();
  }
});

test('T22 [UI·Worktree 窄窗与明暗主题] 超长分支名在窄视口与 280px 窄容器及明暗主题下自动截断无溢出', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t22' });
  try {
    const repo = initGitRepo(path.join(srv.workDir, 't22-narrow'));
    pretrustDir(srv.home, repo);

    const longName = 'wt-20261228-very-long-branch-name-narrow-layout-check';
    const wt = await srv.api('POST', '/api/worktree', { cwd: repo, name: longName });
    expect(wt.status).toBe(200);
    seedSession(srv.home, wt.json.path, { title: 'T22_LONG_BRANCH_SESSION', gitBranch: `gui/${longName}` });

    await prepareApp(page, srv.baseURL);
    await enableShowWorktreeProjects(page);
    await openSeedSession(page, longName, 'T22_LONG_BRANCH_SESSION');

    const capsule = page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /very-long-branch|gui\/wt-/ }).first();
    await expect(capsule).toBeVisible({ timeout: 12_000 });

    // 在浅色与深色主题下分别检查 780px 桌面窄视口顶栏无横向溢出、弹层落在视口内且 280px 窄宽不撑爆
    for (const mode of ['浅色', '深色']) {
      await page.setViewportSize({ width: 1360, height: 900 });
      await switchAppearanceMode(page, mode);
      await page.setViewportSize({ width: 780, height: 800 });
      await page.waitForTimeout(150);

      const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(pageOverflow, `780px 桌面窄视口(${mode}主题)页面不应横向溢出`).toBeLessThanOrEqual(2);

      // 胶囊右侧外观按钮仍在视口内可见（不被超长分支挤压出界）
      const themeBox = await page.locator('[data-cgui="theme-btn"]').first().boundingBox();
      expect(themeBox && themeBox.x + themeBox.width <= 782, `${mode}主题下超长分支胶囊不得挤压顶栏右侧按钮`).toBe(true);

      await capsule.click();
      const dialog = page.getByRole('dialog').first();
      await expect(dialog).toBeVisible({ timeout: 8_000 });

      // 将弹层容器收窄到 280px 验证内部内容与命令区不产生横向溢出
      const dialogOverflow = await dialog.evaluate((el) => {
        el.style.width = '280px';
        el.style.maxWidth = '280px';
        return el.scrollWidth - el.clientWidth;
      });
      expect(dialogOverflow, `280px 窄弹层(${mode}主题)不应横向溢出`).toBeLessThanOrEqual(2);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
  } finally {
    await srv.stop();
  }
});
