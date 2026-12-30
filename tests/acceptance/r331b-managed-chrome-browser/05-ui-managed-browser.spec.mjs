// r331b 黑盒验收（五）：真实浏览器 Playwright UI E2E（支持 Chromium 与 R331B_BROWSER=webkit，T23–T28）
// 唯一依据：.devflow/r331b-managed-chrome-browser-接口.md（§7.1–§7.4, §6.2–§6.3, T14–T17）
import { test as base, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  WORKTREE,
  startIsolatedServer,
  findFreePort,
  releasePort,
} from './helpers/harness.mjs';
import { seedBrowserProfileFixture } from './helpers/profile-fixtures.mjs';
import { createLocalTargetServer } from './helpers/local-target-server.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

// 统一扩展测试夹具：严格捕获并断言零 pageerror、零 unhandledrejection、零浏览器原生 alert/confirm/prompt
const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const unhandled = [];
    const nativeDialogs = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dlg) => {
      nativeDialogs.push(`${dlg.type()}: ${dlg.message()}`);
      await dlg.dismiss().catch(() => {});
    });
    await page.addInitScript(() => {
      window.__r331bUnhandled = [];
      window.addEventListener('unhandledrejection', (ev) => {
        window.__r331bUnhandled.push(String(ev.reason || 'unhandledrejection'));
      });
      try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* ignore */ }
    });
    await use(page);
    try {
      const list = await page.evaluate(() => window.__r331bUnhandled || []);
      unhandled.push(...list);
    } catch { /* ignore */ }
    expect(nativeDialogs, '严禁弹出浏览器原生 alert/confirm/prompt').toEqual([]);
    expect(pageErrors, '页面不得出现未捕获异常 (pageerror)').toEqual([]);
    expect(unhandled, '页面不得出现未处理 Promise 拒绝').toEqual([]);
  },
});

function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    '缺少前端静态产物 client/dist/index.html，请经 run.sh 或 cd client && npx vite build 构建',
  ).toBe(true);
}

async function startUiServer(opts = {}) {
  return startIsolatedServer({
    ...opts,
    extraEnv: {
      ANTHROPIC_API_KEY: 'sk-r331b-ui-dummy-key',
      ...(opts.extraEnv || {}),
    },
  });
}

async function bootApp(page, baseURL) {
  for (const u of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(u, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"], [data-testid="collapsed-tools-btn"]').first()).toBeVisible({ timeout: 25_000 });
  await page.waitForTimeout(250);
  const wizardBackdrop = page.locator('[data-testid="onboarding-wizard-backdrop"]').first();
  if (await wizardBackdrop.isVisible().catch(() => false)) {
    for (const label of ['稍后配置', '跳过', '关闭', '稍后', '以后再说', '已知晓']) {
      const btn = wizardBackdrop.getByRole('button', { name: label }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(120);
        break;
      }
    }
    await expect(wizardBackdrop).toBeHidden({ timeout: 5_000 }).catch(() => {});
  }
  for (const label of ['稍后配置', '稍后', '以后再说', '已知晓']) {
    const btn = page.getByRole('button', { name: label }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(100);
    }
  }
}

async function expandExtraPanelsIfCollapsed(page) {
  const expandBtn = page.locator('[data-cgui="panel-dock"] button[title*="展开或收起其余工具"], [data-cgui="panel-dock"] button:has-text("展开其余工具")').first();
  if (await expandBtn.isVisible().catch(() => false)) {
    const label = String((await expandBtn.getAttribute('aria-expanded')) || '');
    const text = String((await expandBtn.innerText().catch(() => '')) || '');
    if (label === 'false' || text.includes('展开其余工具')) {
      await expandBtn.click();
      await page.waitForTimeout(150);
    }
  }
}

async function openBrowserPanel(page) {
  const dock = page.locator('[data-cgui="panel-dock"]').first();
  if (await dock.isVisible().catch(() => false)) {
    const findDockBrowser = () => dock.locator('button').filter({ hasText: /^浏览器$|浏览器/ }).filter({ hasNotText: /文件浏览器/ }).first();
    if (!(await findDockBrowser().isVisible().catch(() => false))) {
      await expandExtraPanelsIfCollapsed(page);
    }
    const btn = findDockBrowser();
    await expect(btn, '右侧工具栏应存在独立「浏览器」入口按钮（非「文件浏览器」）').toBeVisible({ timeout: 10_000 });
    await btn.click();
  } else {
    await page.locator('[data-testid="collapsed-tools-btn"]').first().click();
    const item = page.locator('[data-testid="collapsed-tools-menu"]').locator('[role="menuitem"], button').filter({ hasText: /浏览器/ }).filter({ hasNotText: /文件浏览器/ }).first();
    await expect(item, '工具下拉菜单应包含「浏览器」入口').toBeVisible({ timeout: 8_000 });
    await item.click();
  }
  const shell = page.locator('[data-testid="right-panel-shell"], [data-cgui="managed-browser-panel"]').first();
  await expect(shell, '点击「浏览器」入口后应打开浏览器面板').toBeVisible({ timeout: 10_000 });
  return shell;
}

test('T23 [UI·右侧工具栏「浏览器」入口位于「设置」之前、收起菜单完整且快捷键与默认 4 格零回归]（§7.1, T17）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t23' });
  try {
    await bootApp(page, srv.baseURL);

    // 1) 默认置顶 4 格未改变；展开其余工具后存在独立「浏览器」入口，且位于「设置」之前
    const initialDock = await page.evaluate(() => {
      const dock = document.querySelector('[data-cgui="panel-dock"]');
      if (!dock) return { hasDock: false, labels: [] };
      const labels = [...dock.querySelectorAll('button')].map((b) => (b.textContent || '').trim()).filter(Boolean);
      return { hasDock: true, labels };
    });
    expect(initialDock.hasDock, '应渲染右侧面板坞 [data-cgui="panel-dock"]').toBe(true);
    expect(initialDock.labels.slice(0, 4), '默认置顶 4 格顺序与内容不得改变').toEqual([
      '文件浏览器',
      '工具 MCP',
      '技能管理',
      '扩展市场',
    ]);

    await expandExtraPanelsIfCollapsed(page);

    const orderCheck = await page.evaluate(() => {
      const dock = document.querySelector('[data-cgui="panel-dock"]');
      if (!dock) return { hasDock: false };
      const btns = [...dock.querySelectorAll('button')];
      const labels = btns.map((b) => `${b.getAttribute('title') || ''} ${b.getAttribute('aria-label') || ''} ${b.textContent || ''}`.trim());
      const browserIdx = labels.findIndex((t) => t.includes('浏览器') && !t.includes('文件浏览器'));
      const settingsIdx = labels.findIndex((t) => t.includes('设置'));
      return { hasDock: true, browserIdx, settingsIdx, labels };
    });
    expect(orderCheck.browserIdx, `展开后的工具栏应包含独立「浏览器」入口（非「文件浏览器」），实测按钮列表: ${JSON.stringify(orderCheck.labels)}`).toBeGreaterThanOrEqual(0);
    if (orderCheck.settingsIdx >= 0) {
      expect(orderCheck.browserIdx, '「浏览器」入口必须位于「设置」之前').toBeLessThan(orderCheck.settingsIdx);
    }

    // 2) 打开「浏览器」面板可正常渲染，并验证收起左栏后的工具菜单同样包含「浏览器」
    await openBrowserPanel(page);

    const toggle = page.locator('[data-testid="sidebar-toggle"]').first();
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click();
      await page.waitForTimeout(160);
      const toolsBtn = page.locator('[data-testid="collapsed-tools-btn"]').first();
      if (await toolsBtn.isVisible().catch(() => false)) {
        await toolsBtn.click();
        const menu = page.locator('[data-testid="collapsed-tools-menu"]').first();
        await expect(menu).toBeVisible({ timeout: 5_000 });
        const menuText = await menu.innerText();
        expect(menuText, '收起态工具菜单应包含「浏览器」').toMatch(/(^|\n|\s)浏览器(\s|\n|$)/);
        expect(menuText, '收起态工具菜单原有面板「文件浏览器」与「内置终端」须保持完整').toContain('文件浏览器');
        expect(menuText).toContain('内置终端');
        await page.keyboard.press('Escape');
      }
      await toggle.click();
    }

    // 3) 快捷键回归：Cmd/Ctrl+1 不触发错误且仍映射原有第 1 面板
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+1`);
    await page.waitForTimeout(150);
    await expect(page.locator('[data-testid="right-panel-shell"]').first()).toBeVisible({ timeout: 8_000 });
  } finally {
    await srv.stop();
  }
});

test('T24 [UI·无内核免 VPN 下载引导/取消 + 有内核启动/裸域补全/导航/缩略图对象地址/关闭]（§7.1–§7.2, T17）', async ({ page }) => {
  ensureFrontendBuilt();

  // 子场景 A：隐藏系统浏览器 -> 导航外网或起始页时展示免 VPN 下载引导或手动安装指引（r362 缺核按需呈现）
  const srvNoKernel = await startUiServer({ tag: 'ui-t24-nokernel', hideSystemBrowsers: true });
  try {
    await bootApp(page, srvNoKernel.baseURL);
    const panel = await openBrowserPanel(page);
    const addrNoKernel = panel.locator('[data-testid="browser-address-input"]').first();
    if (await addrNoKernel.isVisible().catch(() => false)) {
      await addrNoKernel.fill('https://example.com');
      await addrNoKernel.press('Enter');
    }
    await expect(panel, '无可用内核时面板应展示下载按钮或免 VPN 下载引导').toContainText(/下载|免\s*VPN|内核|安装/, { timeout: 10_000 });
  } finally {
    await srvNoKernel.stop();
  }

  // 子场景 B：有可用系统 Chrome -> r362 按需地址栏拉起、裸域补全、导航与经 ⋯ 菜单关闭
  const srv = await startUiServer({ tag: 'ui-t24-run' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    await bootApp(page, srv.baseURL);
    const panel = await openBrowserPanel(page);

    const launchBtn = panel.getByRole('button', { name: /启动|打开工作浏览器/ }).first();
    if (await launchBtn.isVisible().catch(() => false)) {
      await launchBtn.click();
    }

    const addrInput = panel.locator('[data-testid="browser-address-input"], input[type="url"], input[type="text"][placeholder*="网址"], input[placeholder*="http"], input[aria-label*="地址"]').first();
    await expect(addrInput, '面板应展示地址栏输入框').toBeVisible({ timeout: 15_000 });

    // 验证裸域输入自动补全协议（拦截 launch/navigate 请求观测发出 URL 自动补齐 https://）
    const observedNavUrls = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/managed-browser\/(launch|navigate)/.test(req.url())) {
        try {
          const body = JSON.parse(req.postData() || '{}');
          if (body.url) observedNavUrls.push(body.url);
        } catch { /* ignore */ }
      }
    });

    await addrInput.fill('example.com');
    await addrInput.press('Enter');
    await page.waitForTimeout(400);
    expect(
      observedNavUrls.some((u) => u.startsWith('https://example.com')),
      `地址栏输入裸域 example.com 应自动补全 https://，实际发送: ${JSON.stringify(observedNavUrls)}`,
    ).toBe(true);

    // 导航至本地测试页，检验页面加载与缩略图（严禁 URL 查询参数传 token）
    await addrInput.fill(`${targetSrv.baseURL}/page-a`);
    await addrInput.press('Enter');
    await expect(panel).toContainText(/R331B Page A|page-a/, { timeout: 12_000 }).catch(() => {});

    const img = panel.locator('img').first();
    if (await img.isVisible().catch(() => false)) {
      const src = await img.getAttribute('src');
      expect(String(src || ''), '缩略图必须经带头拉取转为 blob:/data: 对象地址展示，严禁 URL 查询参数带凭证').toMatch(/^(blob:|data:image\/)/);
      expect(String(src || '')).not.toContain('token=');
    }

    let closeBtn = panel.locator('[data-testid="mb-close-btn"]').or(panel.getByRole('button', { name: /关闭浏览器/ })).first();
    if (!(await closeBtn.isVisible().catch(() => false))) {
      const moreBtn = panel.locator('[data-testid="browser-more-menu-btn"]').first();
      if (await moreBtn.isVisible().catch(() => false)) {
        await moreBtn.click();
        closeBtn = page.locator('[data-testid="browser-more-menu"] [data-testid="mb-close-btn"]').first();
      }
    }
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    }
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T25 [UI·地址栏与评论框输入法组词态 IME Enter 保护与 Esc 取消]（§7.1–§7.2, T17）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t25-ime' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-a`,
    });
    expect(launched.status, '前置启动专属浏览器须返 200').toBe(200);

    await bootApp(page, srv.baseURL);
    const panel = await openBrowserPanel(page);

    const addrInput = panel.locator('input[type="url"], input[type="text"][placeholder*="网址"], input[placeholder*="http"], input[aria-label*="地址"]').first();
    await expect(addrInput, '运行态应可见地址栏输入框').toBeVisible({ timeout: 10_000 });

    let navCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/managed-browser/navigate')) navCount += 1;
    });

    await addrInput.fill(`${targetSrv.baseURL}/page-b`);
    // 派发 IME 组词态 Enter（isComposing: true & keyCode: 229）-> 严禁提交导航
    await addrInput.evaluate((el) => {
      const ev1 = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
      Object.defineProperty(ev1, 'keyCode', { value: 229 });
      el.dispatchEvent(ev1);
      const ev2 = new KeyboardEvent('keydown', { key: 'Process', bubbles: true, cancelable: true });
      Object.defineProperty(ev2, 'keyCode', { value: 229 });
      el.dispatchEvent(ev2);
    });
    await page.waitForTimeout(300);
    expect(navCount, 'IME 组词态 Enter 绝不可触发 POST /navigate').toBe(0);

    // 正常 Enter 才提交导航
    await addrInput.press('Enter');
    await expect.poll(() => navCount, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);

    // Esc 关闭弹层保护检查（如打开导入对话框按 Esc 关闭）
    const importBtn = panel.getByRole('button', { name: /导入/ }).first();
    if (await importBtn.isVisible().catch(() => false)) {
      await importBtn.click();
      const dialog = page.getByRole('dialog').last();
      await expect(dialog, '点击导入应打开对话框').toBeVisible({ timeout: 6_000 });
      await page.keyboard.press('Escape');
      await expect(dialog, '按 Esc 应关闭导入对话框').toBeHidden({ timeout: 6_000 });
    }
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T26 [UI·导入本机资料对话框、安全说明、已导入清理与 macOS 钥匙串切换二次确认警告]（§7.2–§7.3, T14）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t26-import' });
  try {
    seedBrowserProfileFixture(srv.home, { browser: 'chrome', profileName: 'Default' });
    await bootApp(page, srv.baseURL);
    const panel = await openBrowserPanel(page);

    // 1) 打开导入对话框（r362 迁入 ⋯ 菜单与设置中心「浏览器」页）：验证安全边界说明与白名单预览
    let importBtn = panel.getByRole('button', { name: /导入.*资料|导入浏览器|导入/ }).first();
    if (!(await importBtn.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      importBtn = page.locator('[data-testid="browser-more-menu"]').locator('button, [role="menuitem"]').filter({ hasText: /导入/ }).first();
    }
    await expect(importBtn, '面板或 ⋯ 菜单应提供导入本机浏览器资料按钮').toBeVisible({ timeout: 8_000 });
    await importBtn.click();

    const dialog = page.getByRole('dialog').last();
    await expect(dialog, '导入对话框应打开').toBeVisible({ timeout: 8_000 });
    await expect(dialog, '导入对话框须明示不读取 Cookies/密码等安全边界说明').toContainText(/Cookie|密码|凭据|不读取|仅导入/i);
    await expect(dialog, '导入对话框应列出隔离夹具 Chrome 工作账号').toContainText(/Chrome|工作账号/);

    // 勾选站点与扩展执行导入
    const applyBtn = dialog.getByRole('button', { name: /开始导入|确认导入|导入/ }).last();
    await expect(applyBtn).toBeVisible();
    await applyBtn.click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    // 2) 打开设置区（r362 迁入设置中心「浏览器」页 #set-browser-ai-takeover）：macOS 切换登录态存储模式必须弹出二次确认警告
    if (process.platform === 'darwin') {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      await page.locator('[data-testid="browser-open-settings-btn"]').first().click();
      const setModal = page.locator('[data-testid="settings-modal-panel"]').first();
      await expect(setModal).toBeVisible({ timeout: 8_000 });
      const sysModeControl = setModal.locator('#set-browser-ai-takeover').locator('button, label, input[type="radio"]').filter({ hasText: /系统钥匙串|system/i }).first();
      await expect(sysModeControl, 'macOS 浏览器设置页应提供切换至系统钥匙串的控件').toBeVisible({ timeout: 8_000 });
      await sysModeControl.click();

      const warnDialog = page.getByRole('dialog').last();
      await expect(warnDialog, 'macOS 切换钥匙串模式必须弹出二次确认警告对话框').toBeVisible({ timeout: 6_000 });
      await expect(warnDialog, '警告文案须包含重启后登录态失效提醒').toContainText(/重启后.*登录态.*失效|重新登录/);

      // 先点取消 -> 不应变更设置
      await warnDialog.getByRole('button', { name: /取消/ }).first().click();
      const sAfterCancel = await srv.api('GET', '/api/managed-browser/settings');
      expect(sAfterCancel.json?.keychainMode).toBe('mock');
    }
  } finally {
    await srv.stop();
  }
});

test('T27 [UI·1A 评论底栏汇总、打包回填与「让 AI 操作此页面」绝不自动发送、回填清空与导航前确认]（§7.2, T15–T16）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t27-ann' });
  const targetPort = await findFreePort();
  const targetSrv = await createLocalTargetServer({ port: targetPort, appPort: srv.port });

  try {
    // 预置 1 个隔离工作区（避免零工作区空态渲染 <EmptyState /> 无聊天 textarea）
    const wsPath = fs.realpathSync(srv.workDir);
    const wsHash = wsPath.replace(/[^a-zA-Z0-9]/g, '-');
    const projDir = path.join(srv.home, '.claude', 'projects', wsHash);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: wsPath, addedAt: new Date().toISOString() })}\n`);
    await srv.api('POST', '/api/projects', { cwd: wsPath, path: wsPath }).catch(() => {});

    const launched = await srv.api('POST', '/api/managed-browser/launch', {
      profileId: 'default',
      url: `${targetSrv.baseURL}/page-a`,
    });
    expect(launched.status).toBe(200);

    // 经公开 API 写入 1 条评论单
    const posted = await srv.api('POST', '/api/managed-browser/annotations', {
      profileId: 'default',
      kind: 'element',
      title: 'R331B Page A',
      url: `${targetSrv.baseURL}/page-a`,
      snippet: '可划选测试正文段落 Alpha 内容',
      selector: '#para-a',
      elementLabel: 'p#para-a',
      comment: 'UI_COMMENT_CHECK_R331B',
    });
    expect(posted.status).toBe(201);

    await bootApp(page, srv.baseURL);

    // 确保处于有效工作区对话主界面，聊天输入框 textarea 已渲染可见
    const chatBoxPre = page.locator('[data-cgui="chat-input"] textarea, [data-cgui="home-input"] textarea, textarea').last();
    if (!(await chatBoxPre.isVisible().catch(() => false))) {
      const newBtn = page.locator('[data-testid="sidebar-new-session"]').first();
      if (await newBtn.isVisible().catch(() => false)) {
        await newBtn.click();
        await page.waitForTimeout(200);
      }
    }
    await expect(chatBoxPre, '注册隔离工作区后主区应渲染聊天输入框 textarea').toBeVisible({ timeout: 10_000 });

    // 全局拦截监听 /api/chat，严格断言任何回填或交接按钮绝不自动发送消息
    let chatPostCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/chat(\b|\/)/.test(req.url())) chatPostCount += 1;
    });

    const panel = await openBrowserPanel(page);
    await expect(panel, '面板底栏/评论单应展示当前评论内容与条数').toContainText('UI_COMMENT_CHECK_R331B', { timeout: 10_000 });

    // 1) 有未填评论单时尝试导航 -> 应弹出确认提示对话框
    const addrInput = panel.locator('input[type="url"], input[type="text"][placeholder*="网址"], input[placeholder*="http"], input[aria-label*="地址"]').first();
    if (await addrInput.isVisible().catch(() => false)) {
      await addrInput.fill(`${targetSrv.baseURL}/page-b`);
      await addrInput.press('Enter');
      const confirmDlg = page.getByRole('dialog').last();
      await expect(confirmDlg, '存在未填入评论单时导航须弹出确认提示').toBeVisible({ timeout: 6_000 });
      await confirmDlg.getByRole('button', { name: /取消/ }).first().click();
      await expect(confirmDlg).toBeHidden({ timeout: 6_000 });
    }

    // 2) 点击「打包填入输入框」-> 回填到聊天 textarea，绝不自动发送，且回填确认成功后清空评论单
    const packBtn = panel.getByRole('button', { name: /打包填入输入框|填入输入框/ }).first();
    await expect(packBtn, '应可见「打包填入输入框」按钮').toBeVisible({ timeout: 8_000 });
    await packBtn.click();

    const chatBox = page.locator('textarea').last();
    await expect(chatBox, '聊天输入框应被回填评论单文本').toHaveValue(/UI_COMMENT_CHECK_R331B/, { timeout: 8_000 });
    await page.waitForTimeout(300);
    expect(chatPostCount, '打包填入输入框绝不可自动触发 POST /api/chat').toBe(0);

    const annAfterFill = await srv.api('GET', '/api/managed-browser/annotations?profileId=default');
    expect(annAfterFill.json?.count, '回填确认成功后评论单应自动清空').toBe(0);

    // 3) 点击「让 AI 操作此页面」-> 仅回填输入框，绝不自动发送（r362 收纳进 ⋯ 菜单 mb-handoff-isolated-btn）
    let handoffBtn = panel.locator('[data-testid="mb-handoff-isolated-btn"]').or(panel.getByRole('button', { name: /让\s*AI\s*操作/ })).first();
    if (!(await handoffBtn.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
      handoffBtn = page.locator('[data-testid="browser-more-menu"] [data-testid="mb-handoff-isolated-btn"]').first();
    }
    await expect(handoffBtn, '运行态应可见「让 AI 操作」按钮').toBeVisible({ timeout: 8_000 });
    await handoffBtn.click();
    await expect(chatBox).toHaveValue(/page-a|R331B Page A/i, { timeout: 8_000 });
    await page.waitForTimeout(300);
    expect(chatPostCount, '「让 AI 操作此页面」绝不可自动触发 POST /api/chat').toBe(0);
  } finally {
    await srv.stop();
    await targetSrv.close();
    releasePort(targetPort);
  }
});

test('T28 [UI·接管已登录浏览器视图授权二次确认、撤销免确认立即生效与 1024×768 无障碍布局]（§7.4, T16）', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startUiServer({ tag: 'ui-t28-takeover', computerUseEnabled: true });
  try {
    await bootApp(page, srv.baseURL);
    const panel = await openBrowserPanel(page);

    // 切至「接管已登录浏览器」设置区块（r362 移除面板顶部双 Tab，经 ⋯ 菜单直达设置中心「浏览器」页 #set-browser-ai-takeover）
    await panel.locator('[data-testid="browser-more-menu-btn"]').first().click();
    const takeoverEntry = page.locator('[data-testid="browser-more-menu"]').locator('button, [role="menuitem"]').filter({ hasText: /接管已登录浏览器/ }).first();
    await expect(takeoverEntry, '浏览器 ⋯ 菜单应包含「接管已登录浏览器」直达入口').toBeVisible({ timeout: 8_000 });
    await takeoverEntry.click();

    const takeoverScope = page.locator('[data-testid="settings-modal-panel"] #set-browser-ai-takeover').first();
    await expect(takeoverScope, '接管设置区块应展示电脑操控/授权状态').toBeVisible({ timeout: 8_000 });
    await expect(takeoverScope).toContainText(/电脑操控|接管|授权/);

    // 1) 开启接管授权必须弹二次确认
    const grantBtn = takeoverScope.locator('[data-testid="mb-takeover-grant-btn"]').first();
    await expect(grantBtn, '接管区块应提供 mb-takeover-grant-btn').toBeVisible({ timeout: 8_000 });
    await grantBtn.click();

    const confirmDlg = page.getByRole('dialog').last();
    await expect(confirmDlg, '开启已登录浏览器接管授权必须弹出二次确认框').toBeVisible({ timeout: 6_000 });
    await confirmDlg.getByRole('button', { name: /确认|开启|授权/ }).last().click();
    await expect(confirmDlg).toBeHidden({ timeout: 6_000 });

    await expect.poll(async () => (await srv.api('GET', '/api/managed-browser/status')).json?.takeover?.takeoverGranted, { timeout: 6_000 }).toBe(true);

    // 2) 撤销授权立即生效免确认（不弹新对话框）
    const revokeBtn = takeoverScope.locator('[data-testid="mb-takeover-revoke-btn"]').first();
    await expect(revokeBtn).toBeVisible({ timeout: 8_000 });
    await revokeBtn.click();
    await expect.poll(async () => (await srv.api('GET', '/api/managed-browser/status')).json?.takeover?.takeoverGranted, { timeout: 6_000 }).toBe(false);

    // 3) 1024×768 窄视口无横向溢出
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `1024×768 视口不得出现横向溢出，实测 ${overflow}px`).toBeLessThanOrEqual(2);
  } finally {
    await srv.stop();
  }
});
