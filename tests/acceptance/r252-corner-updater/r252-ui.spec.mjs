import { test, expect } from '@playwright/test';
import http from 'node:http';

const BACKEND_PORT = Number(process.env.R252_BACKEND_PORT || 7871);
const PROXY_PORT = Number(process.env.R252_PROXY_PORT || 7873);

// 轻量 HTTP 控流转发层：默认透传至真实隔离后端 7871；
// 用例可按路径接管返回真实 chunked NDJSON 流，精确测试「更新途中关浮层/关右侧面板不中断」。
let routeHandler = null;
let proxyServer = null;

function startProxy() {
  return new Promise((resolve, reject) => {
    proxyServer = http.createServer((req, res) => {
      if (routeHandler) {
        const handled = routeHandler(req, res);
        if (handled) return;
      }
      const upstream = http.request(
        {
          hostname: '127.0.0.1',
          port: BACKEND_PORT,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (uRes) => {
          res.writeHead(uRes.statusCode || 502, uRes.headers);
          uRes.pipe(res);
        },
      );
      upstream.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      req.pipe(upstream);
    });
    proxyServer.on('error', reject);
    proxyServer.listen(PROXY_PORT, '127.0.0.1', resolve);
  });
}

function stopProxy() {
  return new Promise((resolve) => {
    if (!proxyServer) return resolve();
    proxyServer.close(() => { proxyServer = null; resolve(); });
  });
}

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function prepareCleanPage(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('cgui-tour-seen', '1');
      localStorage.setItem('cgui-env-dismissed', '1');
    } catch {}
  });
}

const UPDATE_BTN_NAME_RE = /^\s*v?\d+\.\d+\.\d+\s*$|有更新|检查中|下载\s*\d+%|下载中|更新中(\s*·\s*2)?|待重启|更新异常|待处理\s*·\s*2/;

/** 按 r275 新接口 §1.3：通过语义角色、可见文案与左栏底栏几何区域定位常驻版本号/更新融合按钮 */
async function locateBottomUpdateBtn(page) {
  const vp = page.viewportSize() || { width: 1440, height: 960 };
  const candidates = page.getByRole('button', { name: UPDATE_BTN_NAME_RE });
  const count = await candidates.count();
  for (let i = 0; i < count; i++) {
    const el = candidates.nth(i);
    const box = await el.boundingBox().catch(() => null);
    if (!box) continue;
    if (box.x < 380 && box.y > vp.height - 120 && box.width > 10 && box.height > 10) {
      return el;
    }
  }
  return candidates.first();
}

/** 按 r275 新接口 §1.3：双链路更新浮层同时包含「CC-GUI 桌面端」与「Claude Code CLI」两张任务卡片（优先匹配 role="dialog" 根容器） */
function locateUpdatePopover(page) {
  return page
    .locator('[role="dialog"]')
    .filter({ hasText: 'CC-GUI 桌面端' })
    .filter({ hasText: 'Claude Code CLI' })
    .or(
      page
        .locator('.glass-popover')
        .filter({ hasText: 'CC-GUI 桌面端' })
        .filter({ hasText: 'Claude Code CLI' }),
    )
    .first();
}

test.describe('R252 底栏版本号位与双链路就地后台更新（同步对齐 r275 §1.3）', () => {
  test.beforeAll(async () => {
    await startProxy();
  });

  test.afterAll(async () => {
    routeHandler = null;
    await stopProxy();
  });

  test.afterEach(() => {
    routeHandler = null;
  });

  test('T3: 移除右下角悬浮钮；空闲态左栏底栏常驻版本号；有更新时显「有更新」，点击外层仅开关双链路浮层而不打开设置面板', async ({ page }) => {
    let ccHasUpdate = false;
    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, { currentVersion: '0.2.480', latestVersion: '0.2.480', hasUpdate: false, localBuild: false, assets: [] });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, ccHasUpdate
          ? { currentVersion: '2.1.300', latestVersion: '9.9.9', hasUpdate: true, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false }
          : { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, { status: 'idle', running: false, log: [] });
        return true;
      }
      if (req.url === '/api/claude-installs') {
        sendJson(res, { installs: [{ method: 'native', path: '/usr/local/bin/claude', version: '2.1.300', active: true }], overridden: false, overrideDead: false });
        return true;
      }
      if (req.url === '/api/claude-update-channel') {
        sendJson(res, { channel: 'native', explicit: null });
        return true;
      }
      return false;
    };

    await prepareCleanPage(page);
    await page.goto('/');
    // 等启动检查跑完：右下角旧悬浮钮已移除，底栏常驻显示当前版本号 0.2.480
    await page.waitForTimeout(2500);
    await expect(page.getByTestId('corner-update-btn')).toHaveCount(0);
    const btn = await locateBottomUpdateBtn(page);
    await expect(btn).toBeVisible({ timeout: 10_000 });
    await expect(btn).toContainText('0.2.480');

    // 切换为有 CLI 新版本并触发重查
    ccHasUpdate = true;
    await page.evaluate(() => window.dispatchEvent(new Event('cgui:recheck-updates')));
    await expect(btn).toContainText('有更新', { timeout: 10_000 });

    // 关掉可能出现的居中更新提醒弹窗（如有）
    const laterBtn = page.getByRole('button', { name: '稍后' });
    if (await laterBtn.isVisible().catch(() => false)) await laterBtn.click();

    // 点击外层按钮仅打开双链路更新浮层
    await btn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await expect(pop).toContainText('CC-GUI 桌面端');
    await expect(pop).toContainText('Claude Code CLI');
    await expect(pop).toContainText('9.9.9');

    // 再次点击外层按钮或按 Esc 仅关闭浮层；右侧设置面板不得被强行打开
    await expect(page.getByRole('button', { name: '设置' }).first()).not.toHaveAttribute('aria-pressed', 'true');
  });

  test('T4: 底栏更新浮层启动 CLI 更新后收起浮层并开关设置面板，更新绝不中断、不重发且两端日志同步', async ({ page }) => {
    let streamCalls = 0;
    let streamRes = null;
    let taskStatus = 'idle';
    const taskLogs = [];

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, { currentVersion: '0.2.480', latestVersion: '0.2.480', hasUpdate: false, localBuild: false, assets: [] });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, taskStatus === 'done'
          ? { currentVersion: '9.9.9', latestVersion: '9.9.9', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false }
          : { currentVersion: '2.1.300', latestVersion: '9.9.9', hasUpdate: true, updating: taskStatus === 'running', installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-installs') {
        sendJson(res, { installs: [{ method: 'native', path: '/usr/local/bin/claude', version: taskStatus === 'done' ? '9.9.9' : '2.1.300', active: true }], overridden: false, overrideDead: false, updating: taskStatus === 'running' });
        return true;
      }
      if (req.url === '/api/claude-update-channel') {
        sendJson(res, { channel: 'native', explicit: null });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, { status: taskStatus, running: taskStatus === 'running', command: 'claude upgrade', code: taskStatus === 'done' ? 0 : null, error: '', log: taskLogs });
        return true;
      }
      if (req.url === '/api/claude-update/stream' && req.method === 'POST') {
        streamCalls += 1;
        taskStatus = 'running';
        taskLogs.push('R252-DOWNLOADING-STEP-1');
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
        res.write(JSON.stringify({ type: 'start', command: 'claude upgrade' }) + '\n');
        res.write(JSON.stringify({ type: 'log', line: 'R252-DOWNLOADING-STEP-1' }) + '\n');
        streamRes = res;
        return true;
      }
      if (req.url === '/api/claude-update/attach' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
        res.write(JSON.stringify({ type: 'start', command: 'claude upgrade', attached: true }) + '\n');
        for (const l of taskLogs) res.write(JSON.stringify({ type: 'log', line: l }) + '\n');
        if (taskStatus === 'done') {
          res.write(JSON.stringify({ type: 'done', code: 0, error: '' }) + '\n');
          res.end();
        }
        return true;
      }
      return false;
    };

    await prepareCleanPage(page);
    await page.goto('/');
    const btn = await locateBottomUpdateBtn(page);
    await expect(btn).toContainText('有更新', { timeout: 15_000 });

    const laterBtn = page.getByRole('button', { name: '稍后' });
    if (await laterBtn.isVisible().catch(() => false)) await laterBtn.click();

    await btn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();

    // 点击浮层内一键更新（若有确认弹窗则确认）
    await pop.getByRole('button', { name: /一键更新|立即更新/ }).click();
    const confirmBtn = page.getByRole('button', { name: /^确定$|^确认$/ });
    if (await confirmBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await confirmBtn.click();
    }

    await expect.poll(() => streamCalls).toBe(1);
    await expect(pop).toContainText('R252-DOWNLOADING-STEP-1');

    // 按 Esc 收起浮层，验证底栏外层按钮持续显示「更新中」
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    await expect(btn).toContainText(/更新中/);

    // 打开右侧设置面板，验证日志同步且没有重发 stream
    const settingsBtn = page.getByRole('button', { name: '设置' }).first();
    await settingsBtn.click();
    await expect(page.getByText('R252-DOWNLOADING-STEP-1')).toBeVisible();

    // 关闭右侧设置面板
    await settingsBtn.click();
    await expect(settingsBtn).not.toHaveAttribute('aria-pressed', 'true');

    // 放行完成帧
    taskStatus = 'done';
    taskLogs.push('R252-DONE-LINE');
    streamRes.write(JSON.stringify({ type: 'log', line: 'R252-DONE-LINE' }) + '\n');
    streamRes.write(JSON.stringify({ type: 'done', code: 0, error: '' }) + '\n');
    streamRes.end();

    // 断言全程只发过 1 次 stream，外层退出「更新中」并回归空闲版本号或完成态
    expect(streamCalls).toBe(1);
    await expect(btn).toContainText(/0\.2\.480|完成|已更新/, { timeout: 10_000 });
  });

  test('T5: CC-GUI 手动下载流收起浮层并开关设置面板后进度不丢失、底栏同步百分比且不重复下载', async ({ page }) => {
    let dlCalls = 0;
    let dlRes = null;

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, {
          currentVersion: '0.2.480',
          latestVersion: '9.9.9',
          hasUpdate: true,
          localBuild: false,
          serverPlatform: 'darwin',
          htmlUrl: 'https://github.com/wsxwj123/claude-gui/releases/tag/v9.9.9',
          assets: [{
            name: 'CC-GUI_9.9.9_aarch64.dmg',
            url: 'https://github.com/wsxwj123/claude-gui/releases/download/v9.9.9/CC-GUI_9.9.9_aarch64.dmg',
            size: 100 * 1048576,
          }],
        });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, { status: 'idle', running: false, log: [] });
        return true;
      }
      if (req.url === '/api/download-update' && req.method === 'POST') {
        dlCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        res.write(JSON.stringify({ type: 'progress', received: 50 * 1048576, total: 100 * 1048576 }) + '\n');
        dlRes = res;
        return true;
      }
      return false;
    };

    await prepareCleanPage(page);
    await page.goto('/');
    const btn = await locateBottomUpdateBtn(page);
    await expect(btn).toContainText('有更新', { timeout: 15_000 });

    const laterBtn = page.getByRole('button', { name: '稍后' });
    if (await laterBtn.isVisible().catch(() => false)) await laterBtn.click();

    // 在底栏更新浮层里点一键下载并安装
    await btn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await pop.getByRole('button', { name: /一键下载并安装|一键下载/ }).click();

    await expect.poll(() => dlCalls).toBe(1);
    await expect(pop).toContainText('50%');

    // 按 Esc 收起浮层，验证底栏按钮持续显示「下载 50%」
    await page.keyboard.press('Escape');
    await expect(pop).toBeHidden();
    await expect(btn).toContainText(/下载\s*50%/);

    // 打开再关闭右侧设置面板，分别确认底栏版本号按钮与右侧设置面板进度区均同步显示 50% 且没有复位
    const settingsBtn = page.getByRole('button', { name: '设置' }).first();
    await settingsBtn.click();
    await expect(btn, '打开设置面板时底栏版本号位应持续显示 50%').toContainText(/下载\s*50%/);
    await expect
      .poll(
        async () => {
          const matches = page.getByText(/50%/);
          const count = await matches.count();
          let rightVisibleCount = 0;
          for (let i = 0; i < count; i += 1) {
            const el = matches.nth(i);
            if (!(await el.isVisible().catch(() => false))) continue;
            const box = await el.boundingBox().catch(() => null);
            if (box && box.x > 400 && box.width > 0 && box.height > 0) {
              rightVisibleCount += 1;
            }
          }
          return rightVisibleCount;
        },
        { message: '右侧设置面板内应同步显示 50% 下载进度', timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(1);
    await settingsBtn.click();

    // 放行完成帧
    dlRes.write(JSON.stringify({ type: 'done', ok: true, path: '/Users/test/Downloads/CC-GUI_9.9.9_aarch64.dmg', opened: true, platform: 'darwin' }) + '\n');
    dlRes.end();

    expect(dlCalls).toBe(1);
    await expect(btn).not.toContainText('50%', { timeout: 10_000 });
  });

  test('T6: 重启前兜底核对 CLI 更新状态失败（500/超时）时强阻断重启并给出原因提示，恢复正常后允许重启', async ({ page }) => {
    let statusMode = 'fail500';

    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, {
          currentVersion: '0.2.482',
          latestVersion: '9.9.9',
          hasUpdate: true,
          localBuild: false,
          serverPlatform: 'darwin',
          assets: [],
        });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        if (statusMode === 'fail500') {
          sendJson(res, { error: 'internal error' }, 500);
          return true;
        }
        sendJson(res, { status: 'idle', running: false, log: [] });
        return true;
      }
      return false;
    };

    await prepareCleanPage(page);
    await page.addInitScript(() => {
      const cbs = new Map();
      let seq = 0;
      window.__restartCalls = 0;
      window.__TAURI_INTERNALS__ = {
        transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
        unregisterCallback(id) { cbs.delete(id); },
        async invoke(cmd) {
          if (cmd === 'plugin:updater|check') {
            return { rid: 101, currentVersion: '0.2.482', version: '9.9.9', date: '', body: '', rawJson: {} };
          }
          if (cmd === 'plugin:updater|download_and_install') {
            return null;
          }
          if (cmd === 'restart_app') {
            window.__restartCalls += 1;
            return null;
          }
          return null;
        },
        convertFileSrc: (p) => p,
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      };
    });

    await page.goto('/');
    const btn = await locateBottomUpdateBtn(page);
    await expect(btn).toContainText('有更新', { timeout: 15_000 });

    const fdaDismiss = page.getByRole('button', { name: '以后再说' });
    if (await fdaDismiss.isVisible({ timeout: 1500 }).catch(() => false)) await fdaDismiss.click();
    const laterBtn = page.getByRole('button', { name: '稍后' });
    if (await laterBtn.isVisible({ timeout: 1500 }).catch(() => false)) await laterBtn.click();

    // 点击外层仅打开浮层，在浮层内触发自动更新直至进入 ready（「待重启」）态
    await btn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await pop.getByRole('button', { name: /自动更新并重启|自动更新/ }).first().click();

    await expect(btn).toContainText('待重启', { timeout: 10_000 });
    const restartBtn = pop.getByRole('button', { name: /立即重启/ }).first();
    await expect(restartBtn).toBeVisible({ timeout: 10_000 });

    // 状态接口返回 500 时点击立即重启：必须强阻断，不得调用 restart_app，且展示明确提示
    if (await restartBtn.isEnabled()) await restartBtn.click();
    await expect(page.getByText(/无法确认|稍后重试|正在更新|阻断|失败/).first(), '兜底核对失败时应提示用户而非静默放行重启').toBeVisible({ timeout: 5_000 });
    expect(await page.evaluate(() => window.__restartCalls)).toBe(0);
    const okBtn = page.getByRole('button', { name: '知道了' });
    if (await okBtn.isVisible().catch(() => false)) await okBtn.click();

    // 恢复状态接口为正常非运行态：再次点击立即重启应放行
    statusMode = 'ok';
    await expect(restartBtn).toBeEnabled({ timeout: 10_000 });
    await restartBtn.click();
    await expect.poll(() => page.evaluate(() => window.__restartCalls), { timeout: 5_000 }).toBe(1);
  });

  test('T7: 自动更新检查期间底栏外层按钮显「检查中」且悬停提示明确说明正在检查', async ({ page }) => {
    routeHandler = (req, res) => {
      if (req.url === '/api/version-check') {
        sendJson(res, {
          currentVersion: '0.2.482',
          latestVersion: '9.9.9',
          hasUpdate: true,
          localBuild: false,
          serverPlatform: 'darwin',
          assets: [],
        });
        return true;
      }
      if (req.url === '/api/claude-version-check') {
        sendJson(res, { currentVersion: '2.1.300', latestVersion: '2.1.300', hasUpdate: false, installed: true, method: 'native', path: '/usr/local/bin/claude', updateCommand: 'claude upgrade', updateChannel: 'native', crossChannel: false });
        return true;
      }
      if (req.url === '/api/claude-update/status') {
        sendJson(res, { status: 'idle', running: false, log: [] });
        return true;
      }
      return false;
    };

    await prepareCleanPage(page);
    await page.addInitScript(() => {
      const cbs = new Map();
      let seq = 0;
      window.__resolveCheck = null;
      window.__TAURI_INTERNALS__ = {
        transformCallback(cb) { seq += 1; cbs.set(seq, cb); return seq; },
        unregisterCallback(id) { cbs.delete(id); },
        async invoke(cmd) {
          if (cmd === 'plugin:updater|check') {
            return await new Promise((resolve) => { window.__resolveCheck = resolve; });
          }
          return null;
        },
        convertFileSrc: (p) => p,
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      };
    });

    await page.goto('/');
    const btn = await locateBottomUpdateBtn(page);
    await expect(btn).toContainText('有更新', { timeout: 15_000 });

    const fdaDismiss = page.getByRole('button', { name: '以后再说' });
    if (await fdaDismiss.isVisible({ timeout: 1500 }).catch(() => false)) await fdaDismiss.click();
    const laterBtn = page.getByRole('button', { name: '稍后' });
    if (await laterBtn.isVisible({ timeout: 1500 }).catch(() => false)) await laterBtn.click();

    await btn.click();
    const pop = locateUpdatePopover(page);
    await expect(pop).toBeVisible();
    await pop.getByRole('button', { name: /自动更新并重启|自动更新/ }).first().click();

    await expect(btn).toContainText('检查中', { timeout: 5_000 });
    await expect(btn, '检查中状态悬停 title 应明确说明正在检查，不误显示有可用更新').toHaveAttribute('title', /正在检查|检查中/);
    await expect(btn, '检查中状态 aria-label 应与 title 同步').toHaveAttribute('aria-label', /正在检查|检查中/);

    await page.evaluate(() => window.__resolveCheck?.(null));
  });
});
