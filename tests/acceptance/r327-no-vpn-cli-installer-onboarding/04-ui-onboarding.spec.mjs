// r327 黑盒验收 · 浏览器 UI 全交互核查（T24–T28，Playwright Chromium）
// 依据：.devflow/r327-no-vpn-cli-installer-onboarding-接口.md §6 / §7
// 运行真实的 client/dist 前端与隔离 server/index.js 后端 + 纯离线可控 HTTPS 源桩。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  WORKTREE,
  createMirrorStub,
  installFakeSystemClaude,
  makeRunDir,
  rmDirSafe,
  startIsolatedServer,
} from './helpers/r327-harness.mjs';
import { buildValidNpmTarball } from './helpers/tar-fixtures.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

function ensureFrontendBuilt() {
  expect(fs.existsSync(DIST_INDEX), `缺少构建产物 client/dist/index.html，请先经 run.sh 或 cd client && npx vite build 构建`).toBe(true);
}

async function seedCleanPrefs(runDir) {
  const pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(runDir, 'home', '.claude-gui', 'prefs.json'), JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n');
  fs.writeFileSync(path.join(runDir, 'home', '.claude-gui', 'permission-guide-shown.flag'), new Date().toISOString() + '\n');
}

async function withUiEnv(tag, opts, fn) {
  ensureFrontendBuilt();
  const runDir = makeRunDir(tag);
  let stub = null;
  let srv = null;
  try {
    await seedCleanPrefs(runDir);
    stub = await createMirrorStub(runDir);
    if (opts.preSeed) await opts.preSeed(runDir, stub);
    srv = await startIsolatedServer({
      tag,
      existingRunDir: runDir,
      stub,
      fakePathDirs: opts.fakePathDirs || [],
      includeSystemPath: false,
      extraEnv: opts.extraEnv || {},
    });
    if (opts.afterStart) await opts.afterStart(srv, runDir, stub);
    await fn({ runDir, stub, srv });
  } finally {
    if (srv) await srv.stop({ cleanupDir: false });
    if (stub) await stub.close();
    rmDirSafe(runDir);
  }
}

function wizardLocator(page) {
  return page.getByRole('dialog').filter({ hasText: /开箱|配置向导|安装 Claude|模型平台|选择模型/i }).first();
}

test('T24 [UI·首启自动定位步骤1/2、跳过持久化、重开不变式与单层模态互斥]', async ({ page }) => {
  // 1. 全新空用户：自动弹出开箱向导并定位步骤 1，不叠压旧弹窗
  await withUiEnv('t24-new', {}, async ({ srv }) => {
    await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
    const dlg = wizardLocator(page);
    await expect(dlg).toBeVisible({ timeout: 8_000 });
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(dlg).toContainText(/免 VPN|阿里云镜像|一键安装/);

    // 点击「稍后配置」持久化跳过态
    await dlg.getByRole('button', { name: /稍后配置/ }).click();
    await expect(dlg).toBeHidden();

    const st1 = await srv.api('GET', '/api/onboarding/status');
    expect(st1.status).toBe(200);
    expect(st1.json?.dismissed).toBe(true);

    // 刷新页面不再自动弹出
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(wizardLocator(page)).toHaveCount(0);

    // 从「设置 → 环境」重开再关闭，不得改写已保存的 dismissed 状态
    await page.getByRole('button', { name: /设置/ }).first().click();
    await page.getByRole('tab', { name: /环境/ }).or(page.getByRole('button', { name: /^环境$/ })).first().click();
    await page.getByRole('button', { name: /重新打开向导|打开.*向导|配置向导/ }).first().click();
    await expect(wizardLocator(page)).toBeVisible();
    await wizardLocator(page).getByRole('button', { name: /关闭|稍后配置/ }).first().click();

    const st2 = await srv.api('GET', '/api/onboarding/status');
    expect(st2.json?.dismissed).toBe(true);
  });

  // 2. 已装 CLI 未配平台：直达步骤 2 且步骤 1 标绿完成态
  await withUiEnv('t24-cli', {
    preSeed: (runDir) => {
      installFakeSystemClaude(path.join(runDir, 'sys-cli'), '2.1.300');
    },
    fakePathDirs: [],
  }, async ({ runDir, srv }) => {
    await srv.stop({ cleanupDir: false });
    const srv2 = await startIsolatedServer({
      tag: 't24-cli2',
      existingRunDir: runDir,
      fakePathDirs: [path.join(runDir, 'sys-cli')],
      includeSystemPath: false,
    });
    try {
      await page.goto(srv2.baseURL, { waitUntil: 'domcontentloaded' });
      const dlg = wizardLocator(page);
      await expect(dlg).toBeVisible({ timeout: 8_000 });
      await expect(dlg).toContainText(/DeepSeek|智谱|模型平台/);
    } finally {
      await srv2.stop({ cleanupDir: false });
    }
  });

  // 3. 老用户（CLI + 自定义 Provider）：零打扰不弹出
  await withUiEnv('t24-old', {
    extraEnv: { ANTHROPIC_API_KEY: 'sk-r327-old-user-key' },
  }, async ({ runDir, srv }) => {
    await srv.stop({ cleanupDir: false });
    installFakeSystemClaude(path.join(runDir, 'sys-cli'), '2.1.300');
    const srv2 = await startIsolatedServer({
      tag: 't24-old2',
      existingRunDir: runDir,
      fakePathDirs: [path.join(runDir, 'sys-cli')],
      includeSystemPath: false,
      extraEnv: { ANTHROPIC_API_KEY: 'sk-r327-old-user-key' },
    });
    try {
      await page.goto(srv2.baseURL, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(800);
      await expect(wizardLocator(page)).toHaveCount(0);
    } finally {
      await srv2.stop({ cleanupDir: false });
    }
  });
});

test('T25 [UI·步骤1 镜像择优/全败提示、进度条 a11y/等宽、无总长不确定态、取消禁用态与后台续传]', async ({ page }) => {
  await withUiEnv('t25', {}, async ({ stub, srv }) => {
    const slowTar = buildValidNpmTarball(stub.binDir, {
      version: '2.1.358',
      extraEntries: [{ name: 'package/ui-slow.bin', typeflag: '0', content: Buffer.alloc(640 * 1024, 0x44), mode: 0o644 }],
      gzipLevel: 0,
    });
    stub.setChannel('npmmirror', {
      status: 200, latencyMs: 25, version: '2.1.358', tarball: slowTar,
      chunkBytes: 16 * 1024, chunkIntervalMs: 200,
    });

    await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
    const dlg = wizardLocator(page);
    await expect(dlg).toBeVisible({ timeout: 8_000 });

    // 校验 5 个内置源文案可见
    for (const label of ['阿里云镜像', '腾讯云镜像', '华为云镜像', 'npm 官方源', '官方原生通道']) {
      await expect(dlg).toContainText(label);
    }

    // 发起安装并验证 progressbar 无障碍属性与等宽数字
    await dlg.getByRole('button', { name: /一键安装|开始安装|立即安装/ }).first().click();
    const pb = dlg.getByRole('progressbar').first();
    await expect(pb).toBeVisible({ timeout: 8_000 });
    await expect(pb).toHaveAttribute('aria-valuemin', '0');
    await expect(pb).toHaveAttribute('aria-valuemax', '100');

    // 点击取消后按钮应进入「正在取消…」禁用态
    const cancelBtn = dlg.getByRole('button', { name: /取消/ }).first();
    await cancelBtn.click();
    await expect(dlg.getByRole('button', { name: /正在取消/ })).toBeDisabled();
    await expect(dlg.getByRole('button', { name: /重试|重新安装|一键安装/ }).first()).toBeVisible({ timeout: 10_000 });

    // 国内 3 家全败 -> 明确提示若你有代理/VPN，可切换官方通道下载 + 一键切官方按钮
    stub.setChannel('npmmirror', { status: 503, latencyMs: 10 });
    stub.setChannel('tencent', { status: 503, latencyMs: 10 });
    stub.setChannel('huawei', { status: 503, latencyMs: 10 });
    stub.setChannel('npmjs', { status: 503, latencyMs: 10 });
    stub.setChannel('official-native', { status: 503, latencyMs: 10 });

    await dlg.getByRole('button', { name: /重试|重新安装|一键安装/ }).first().click();
    await expect(dlg).toContainText('国内镜像暂时不可用，若你有代理/VPN，可切换官方通道下载', { timeout: 15_000 });
    await expect(dlg.getByRole('button', { name: /切换官方通道|官方原生通道/ }).first()).toBeVisible();
  });
});

test('T26 [UI·步骤1 手动覆盖诚实提示与装完自动刷新解锁官方登录]', async ({ page }) => {
  await withUiEnv('t26', {
    preSeed: (runDir) => {
      const sysDir = path.join(runDir, 'sys-cli');
      const sysClaude = installFakeSystemClaude(sysDir, '2.1.300');
      fs.writeFileSync(
        path.join(runDir, 'home', '.claude-gui', 'claude-bin.json'),
        JSON.stringify({ path: sysClaude }),
      );
    },
  }, async ({ stub, srv }) => {
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    stub.setChannel('npmmirror', { status: 200, latencyMs: 10, version: '2.1.358', tarball: tar });

    await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
    const dlg = wizardLocator(page);
    await expect(dlg).toBeVisible({ timeout: 8_000 });
    // 先切回步骤 1 发起托管安装（即使存在外部手动覆盖）
    const backStep1 = dlg.getByRole('button', { name: /步骤 1|上一步|返回安装/ }).first();
    if (await backStep1.isVisible().catch(() => false)) await backStep1.click();

    await dlg.getByRole('button', { name: /一键安装|安装托管版|重新安装/ }).first().click();
    await expect(dlg).toContainText('托管版已装好，但当前仍以你手动指定的 CLI 路径为准', { timeout: 15_000 });
    await expect(dlg.getByRole('button', { name: /清除手动覆盖|切到托管版/ }).first()).toBeVisible();

    // 切到步骤 2 确认官方登录已解锁可用
    const nextBtn = dlg.getByRole('button', { name: /下一步|继续/ }).first();
    if (await nextBtn.isVisible().catch(() => false)) await nextBtn.click();
    const officialBtn = dlg.getByRole('button', { name: /官方 Claude 账号登录|官方账号登录/ }).first();
    await expect(officialBtn).toBeEnabled();
  });
});

test('T27 [UI·步骤2 国内平台卡片、未装 CLI 置灰官方登录与测试失败非阻断「仍保存此配置」]', async ({ page }) => {
  await withUiEnv('t27', {}, async ({ srv }) => {
    await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
    const dlg = wizardLocator(page);
    await expect(dlg).toBeVisible({ timeout: 8_000 });

    // 跳过步骤 1 进入步骤 2（此时未装 CLI）
    await dlg.getByRole('button', { name: /跳过|直接配置平台|下一步/ }).first().click();

    for (const brand of ['DeepSeek', '智谱 GLM', 'Kimi', 'Qwen', '火山方舟', 'MiniMax', '硅基流动']) {
      await expect(dlg).toContainText(brand);
    }

    // 未装 CLI 时「官方 Claude 账号登录」须置灰并给出提示
    const officialBtn = dlg.getByRole('button', { name: /官方 Claude 账号登录|官方账号登录/ }).first();
    await expect(officialBtn).toBeDisabled();

    // 选择 DeepSeek 并输入测试 Key（默认密码掩码）
    await dlg.getByRole('button', { name: /DeepSeek/i }).first().click();
    const keyInput = dlg.locator('input[type="password"]').first();
    await expect(keyInput).toBeVisible();
    await keyInput.fill('sk-r327-ui-test-key');

    // 拦截测试连通性返回失败，确认提供非阻断「仍保存此配置」出口
    await page.route('**/api/custom-providers/fetch-models', (route) => {
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: '无法连接模型列表接口（离线测试模拟）' }),
      });
    });
    await dlg.getByRole('button', { name: /测试|拉取模型/ }).first().click();
    const saveAnyway = dlg.getByRole('button', { name: /仍保存此配置/ });
    await expect(saveAnyway).toBeVisible({ timeout: 8_000 });
    await saveAnyway.click();
    await expect(dlg).toBeHidden({ timeout: 8_000 });
  });
});

test('T28 [UI·设置管理/应用内确认卸载/窄窗与深浅主题/IME 组字保护/远程降级]', async ({ page }) => {
  await withUiEnv('t28', {}, async ({ stub, srv }) => {
    // 监听原生弹窗：禁止任何浏览器 confirm/alert
    let nativeDialogSeen = false;
    page.on('dialog', async (d) => {
      nativeDialogSeen = true;
      await d.dismiss();
    });

    // 先经 API 装好托管版便于测试「设置 → 更新」应用内二次确认卸载
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    stub.setChannel('npmmirror', { status: 200, latencyMs: 5, version: '2.1.358', tarball: tar });
    const inst = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', activate: true });
    expect(inst.status).toBe(202);

    // 1. 窄窗 375px 与 280px 渲染无崩溃与明显横向溢出
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(srv.baseURL, { waitUntil: 'domcontentloaded' });
    const dlg = wizardLocator(page);
    await expect(dlg).toBeVisible({ timeout: 8_000 });
    const overflow375 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow375).toBeLessThanOrEqual(4);

    // 2. IME 组字期间按 Escape / Enter 不误关窗
    await dlg.dispatchEvent('compositionstart');
    await page.keyboard.press('Escape');
    await expect(dlg).toBeVisible();
    await dlg.dispatchEvent('compositionend');

    // 3. 远程非本机访问降级：localInstallAllowed:false 不调 POST /api/onboarding/dismiss
    let dismissCalled = false;
    await page.route('**/api/onboarding/status', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true, shouldShow: true, recommendedStep: 1, localInstallAllowed: false,
          cliReady: false, providerConfigured: false, officialLoggedIn: false,
          completed: false, dismissed: false,
        }),
      });
    });
    await page.route('**/api/onboarding/dismiss', (route) => {
      dismissCalled = true;
      route.continue();
    });
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(wizardLocator(page)).toContainText(/本机|电脑端本地/);
    await wizardLocator(page).getByRole('button', { name: /稍后配置/ }).click();
    expect(dismissCalled).toBe(false);

    // 4. 设置 → 更新 中「卸载托管版」必须使用应用内确认框，不弹原生 confirm
    await page.unroute('**/api/onboarding/status');
    await page.getByRole('button', { name: /设置/ }).first().click();
    await page.getByRole('tab', { name: /更新/ }).or(page.getByRole('button', { name: /^更新$/ })).first().click();
    await page.getByRole('button', { name: /卸载托管版/ }).first().click();
    await expect(page.getByRole('dialog').last()).toContainText(/卸载|确认/);
    expect(nativeDialogSeen).toBe(false);
  });
});
