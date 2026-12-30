// r335 纯黑盒前端交互验收测试（Playwright Chromium：T22–T26）
// 依据：.devflow/r335-cloudflared-tunnel-and-remote-host-接口.md（§5.1, §5.2, S11, S19）
// 覆盖：设置搜索直达与网络页签、公网隧道强口令引导与随机生成、离线二维码零外网与无限时长提示、
//       紧急熔断应用内确认框、超长 250+ 字符域名二维码与活跃会话踢下线/审计清空保留在线数、
//       远程主机 SSH CRUD/私钥候选下拉/连通测试/右侧 SSH 终端标签页/危险确认删除、
//       手机端公网登录/错密限速/网络设置只读态/退出登录与急停实时回登录页、
//       280px 窄宽与浅色/深色主题零横向溢出、全程零原生 alert/confirm/prompt 与零 pageerror。
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import { findUiSelectByOption, selectUiOption } from '../ui-select-helper.mjs';
import {
  WORKTREE,
  startIsolatedServer,
  startTunnelEdgeProxy,
  httpRaw,
  tunnelHeaders,
  tunnelLogin,
  createSshKeyFile,
  setStrongTunnelPassword,
} from './lib.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

const test = base.extend({
  page: async ({ page }, use) => {
    const pageErrors = [];
    const nativeDialogs = [];
    const externalRequests = [];
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
    page.on('dialog', async (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      await dialog.dismiss().catch(() => {});
    });
    page.on('request', (req) => {
      const url = req.url();
      if (!/^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)|data:|blob:|about:|chrome-extension:)/i.test(url)) {
        externalRequests.push(url);
      }
    });
    page._r335ExternalRequests = externalRequests;
    await use(page);
    expect(nativeDialogs, '严禁触发浏览器原生 alert/confirm/prompt 弹窗').toEqual([]);
    expect(pageErrors, '页面不应出现未捕获异常 (pageerror)').toEqual([]);
    expect(externalRequests, '本地桌面端与二维码渲染严禁产生任何外网请求').toEqual([]);
  },
});

test.beforeAll(() => {
  expect(
    fs.existsSync(DIST_INDEX),
    `前端静态产物不存在 (${DIST_INDEX})，请先在工作树运行 cd client && npx vite build`,
  ).toBe(true);
});

async function prepareApp(page, baseURL) {
  // 兼容 r327 首启开箱向导：经公开接口关闭首启弹窗，防止遮挡交互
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

async function openSettingsNetwork(page, { searchTerm = null } = {}) {
  const searchBox = page.getByPlaceholder(/搜索设置/).first();
  if (!(await searchBox.isVisible().catch(() => false))) {
    const settingsBtn = page.locator('[data-cgui="settings-btn"]').first();
    if (await settingsBtn.isVisible().catch(() => false)) {
      await settingsBtn.click();
    } else {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
    }
    await expect(searchBox, '应成功打开设置面板并显示设置搜索框').toBeVisible({ timeout: 12_000 });
  }
  if (searchTerm) {
    await searchBox.fill(searchTerm);
    const hit = page.getByRole('button', { name: new RegExp(searchTerm, 'i') }).first();
    await expect(hit, `设置搜索「${searchTerm}」应命中直达结果`).toBeVisible({ timeout: 8_000 });
    await hit.click();
    return;
  }
  const netTab = page.getByRole('tab', { name: /^网络$/ })
    .or(page.getByRole('button', { name: '网络', exact: true }))
    .first();
  await expect(netTab, '设置面板应包含「网络」页签').toBeVisible({ timeout: 10_000 });
  await netTab.click();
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

test('T22 [UI·公网加密隧道全流程] 设置搜索直达、强口令禁用门禁与随机生成、无限时长/离线二维码零外网与应用内紧急熔断（§5.1/S11）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t22' });
  try {
    srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-ui-t22-qr' });
    await prepareApp(page, srv.baseURL);

    // 1) 设置搜索「隧道」直达公网加密隧道区块
    await openSettingsNetwork(page, { searchTerm: '隧道' });
    const tunnelSection = page.locator('section, div')
      .filter({ hasText: /公网加密隧道|公网隧道/ })
      .filter({ has: page.getByRole('button', { name: /开启公网隧道|启动隧道|开启隧道/ }) })
      .last();
    await expect(tunnelSection, '设置→网络应展示公网加密隧道管理区').toBeVisible({ timeout: 12_000 });

    // 2) 未设强口令时开启按钮须禁用，且强口令输入禁自动填充/拼写检查
    const startBtn = tunnelSection.getByRole('button', { name: /开启公网隧道|启动隧道|开启隧道/ }).first();
    await expect(startBtn, '未达强口令门槛时开启按钮须处于禁用态').toBeDisabled();

    const pwdInput = tunnelSection.locator('input[type="password"], input[placeholder*="强口令"], input[placeholder*="口令"]').first();
    if (await pwdInput.isVisible().catch(() => false)) {
      const ac = await pwdInput.getAttribute('autocomplete');
      expect(ac || '', '强口令输入框须禁用浏览器已有密码自动填充').toMatch(/new-password|off/i);
      const sc = await pwdInput.getAttribute('spellcheck');
      expect(sc, '强口令输入框须关闭 spellcheck').toBe('false');
    }

    // 3) 一键生成高熵随机强口令并当场一次性显示，解锁开启按钮
    const genBtn = tunnelSection.getByRole('button', { name: /一键生成|随机生成|生成强口令/ }).first();
    await expect(genBtn, '未达强口令门槛时应提供一键生成随机强口令引导按钮').toBeVisible({ timeout: 8_000 });
    await genBtn.click();
    await expect(startBtn, '生成随机强口令后开启隧道按钮应解锁可用').toBeEnabled({ timeout: 10_000 });

    // 4) 验证三档访问范围均可选且默认「与局域网一致」；切换至「不限时长（不自动关闭）」启动
    const sectionTextBefore = await tunnelSection.innerText();
    expect(sectionTextBefore).toMatch(/与局域网一致/);
    expect(sectionTextBefore).toMatch(/交互对话|只读观摩/);

    const infOption = tunnelSection.getByRole('button', { name: /不限时长|不自动关闭/ })
      .or(tunnelSection.locator('option', { hasText: /不限时长|不自动关闭/ }))
      .first();
    const infOptSel = await findUiSelectByOption(page, tunnelSection, (o) => /不限时长|不自动关闭/.test(o.text));
    if (infOptSel) {
      await selectUiOption(page, infOptSel, { label: /不限时长|不自动关闭/ });
    } else if (await infOption.evaluate((el) => el.tagName === 'OPTION').catch(() => false)) {
      const sel = infOption.locator('xpath=..');
      const val = await infOption.getAttribute('value');
      await selectUiOption(page, sel, { value: val ?? '' });
    } else if (await infOption.isVisible().catch(() => false)) {
      await infOption.click();
    }

    await startBtn.click();

    // 5) 运行态展示纯净 HTTPS URL、离线二维码（零外网请求）与不自动关闭提示
    await expect(tunnelSection.getByText(/https:\/\/r335-ui-t22-qr\.trycloudflare\.com\//)).toBeVisible({ timeout: 12_000 });
    const runText = await tunnelSection.innerText();
    expect(runText, '运行态公网地址绝不含 query 参数或令牌').not.toMatch(/trycloudflare\.com\/[?#]/);
    expect(runText, '无限时长运行态应展示不自动关闭柔和提示').toMatch(/不自动关闭|手动停止|不限时长/);

    const qrVisual = tunnelSection.locator('svg[role="img"], svg[aria-label*="二维码"], canvas, img[src^="data:image/"]').first();
    await expect(qrVisual, '运行态须展示纯本地离线生成的二维码').toBeVisible({ timeout: 8_000 });
    expect(page._r335ExternalRequests, '生成与展示二维码全程零外网请求').toEqual([]);

    // 6) 红色「紧急关停并踢出全部设备」→ 弹出应用内确认对话框（严禁原生 confirm），取消保留，确认停止
    const emgBtn = tunnelSection.getByRole('button', { name: /紧急关停/ }).first();
    await expect(emgBtn).toBeVisible();
    await emgBtn.click();

    const confirmDlg = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(confirmDlg, '点击紧急关停须弹出应用内确认框').toBeVisible({ timeout: 8_000 });
    await confirmDlg.getByRole('button', { name: /取消/ }).first().click();
    await expect(tunnelSection.getByText(/r335-ui-t22-qr\.trycloudflare\.com/)).toBeVisible();

    await emgBtn.click();
    const confirmDlg2 = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(confirmDlg2).toBeVisible();
    await confirmDlg2.getByRole('button', { name: /确认|立即关停|紧急关停/ }).last().click();

    await expect(tunnelSection.getByText(/r335-ui-t22-qr\.trycloudflare\.com/)).toBeHidden({ timeout: 10_000 });
    const stAfter = await srv.api('GET', '/api/tunnel/status');
    expect(stAfter.json?.state).toBe('stopped');
  } finally {
    await srv.stop();
  }
});

test('T23 [UI·超长域名离线二维码、活跃会话踢下线与审计清空保在线数] 250+ 字符域名二维码、踢设备与清空审计（§5.1/S11/S19）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t23' });
  try {
    const pwd = await setStrongTunnelPassword(srv, 'R335!LongQrPass#2026');
    // 构造 251 字符合法多段公网域名（覆盖 S11 250+ 字符离线 QR 渲染且 ≤287 字节）
    const longHost = `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}.${'d'.repeat(50)}.${'e'.repeat(35)}.example.com`;
    expect(longHost.length).toBeGreaterThanOrEqual(245);
    const secretTok = 'eyJhIjoiUjMzNV9VSV9MT05HX1RPS0VOXzEyMzQ1Njc4OTAiLCJ0IjoiNzc3In0=';

    const put = await srv.api('PUT', '/api/tunnel/named-config', { hostname: longHost, token: secretTok });
    expect(put.status).toBe(200);
    srv.setFakeCfState({ mode: 'named-ok' });
    const st = await srv.api('POST', '/api/tunnel/start', { mode: 'named', durationMinutes: 240 });
    expect(st.status).toBe(200);

    // 经长域名登录 1 台设备并触发 1 次 LOCAL_ONLY 拦截以生成审计记录
    const lg = await tunnelLogin(srv.port, longHost, pwd, {
      cfIp: '203.0.113.231',
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    expect(lg.status).toBe(200);
    const lo = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/tunnel/status',
      headers: tunnelHeaders(longHost, { cfIp: '203.0.113.231', cookie: lg.cookie.pair }),
    });
    expect(lo.status).toBe(403);

    await prepareApp(page, srv.baseURL);
    await openSettingsNetwork(page);

    // 1) 超长域名二维码本地离线渲染且绝不含明文令牌
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain(secretTok.slice(0, 12));
    const qrOrFallback = page.locator('svg[role="img"], svg[aria-label*="二维码"], canvas, img[src^="data:image/"]').first();
    await expect(qrOrFallback, '250+ 字符合法域名应离线渲染二维码').toBeVisible({ timeout: 10_000 });
    expect(page._r335ExternalRequests).toEqual([]);

    // 2) 展示脱敏 IP 与活跃设备，并展示审计日志；点击清空审计后保留实时在线会话数
    await expect(page.getByText(/203\.0\.\*\.\*/).first(), '活跃会话或审计应展示脱敏 IP 203.0.*.*').toBeVisible({ timeout: 10_000 });

    const clearAuditBtn = page.getByRole('button', { name: /清空审计|清空日志|清空记录/ }).first();
    await expect(clearAuditBtn, '审计区应提供一键清空按钮').toBeVisible({ timeout: 10_000 });
    await clearAuditBtn.click();
    // 若弹出应用内确认则点确认
    const maybeConfirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    if (await maybeConfirm.getByRole('button', { name: /确认清空|确认/ }).first().isVisible().catch(() => false)) {
      await maybeConfirm.getByRole('button', { name: /确认清空|确认/ }).first().click();
    }
    await expect.poll(async () => {
      const a = await srv.api('GET', '/api/tunnel/audit');
      return a.json?.events?.length === 0 && a.json?.stats?.activeSessions === 1;
    }, { timeout: 10_000 }).toBe(true);

    // 3) 点击单设备「踢下线」后该 Cookie 立即失效返 401
    const kickBtn = page.getByRole('button', { name: /踢下线|撤销|下线/ }).first();
    await expect(kickBtn, '活跃会话行应提供单条踢下线按钮').toBeVisible({ timeout: 8_000 });
    await kickBtn.click();
    await expect.poll(async () => {
      const chk = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/model',
        headers: tunnelHeaders(longHost, { cfIp: '203.0.113.231', cookie: lg.cookie.pair }),
      });
      return chk.status;
    }, { timeout: 10_000 }).toBe(401);
  } finally {
    await srv.stop();
  }
});

test('T24 [UI·远程主机 SSH 管理、连通测试、右侧 SSH 终端与危险确认删除] 私钥候选/IME 防误提交/打开终端（§5.1/§5.2）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t24' });
  try {
    createSshKeyFile(srv.home, 'id_ed25519_ui', { mode: 0o600 });
    srv.setFakeSshState({
      default: { os: 'Linux', claudeVersion: '2.1.358', existingDirs: ['workspace/app'] },
    });

    await prepareApp(page, srv.baseURL);
    await openSettingsNetwork(page, { searchTerm: '远程主机' });

    // 1) 点击新增主机，验证明确提示不保存明文密码、填写表单（选择本机私钥下拉 + IME 组合态 Enter 不误提交）
    const addBtn = page.getByRole('button', { name: /新增主机|添加主机|新建主机|添加远程主机/ }).first();
    await expect(addBtn, '远程主机 SSH 管理区应提供新增按钮').toBeVisible({ timeout: 12_000 });
    await addBtn.click();

    const formScope = page.getByRole('dialog').last().or(page.locator('form').last());
    await expect(formScope).toBeVisible({ timeout: 8_000 });
    expect(await formScope.innerText(), '表单须明确提示不保存明文密码').toMatch(/不保存.*密码|明文密码|ssh-agent|私钥/);

    // 填写别名、主机、用户名，切换私钥模式并选 id_ed25519_ui
    const aliasInput = formScope.getByLabel(/别名/).or(formScope.getByPlaceholder(/别名|GPU|开发机/)).first();
    await aliasInput.fill('GPU 开发机');

    // 验证中文输入法组合态按 Enter 不误提交表单
    await aliasInput.dispatchEvent('compositionstart');
    await aliasInput.press('Enter');
    await aliasInput.dispatchEvent('compositionend');
    await expect(formScope, 'IME 组合态按 Enter 绝不可误提交关闭表单').toBeVisible();

    const hostInput = formScope.getByLabel(/主机|地址|IP/).or(formScope.getByPlaceholder(/10\.|主机|域名|IP/)).first();
    await hostInput.fill('10.88.0.1');
    const userInput = formScope.getByLabel(/用户名|用户/).or(formScope.getByPlaceholder(/root|dev|用户/)).first();
    await userInput.fill('dev');

    const keyModeOpt = formScope.getByRole('radio', { name: /私钥|~\/\.ssh/ })
      .or(formScope.getByRole('button', { name: /私钥|~\/\.ssh/ }))
      .first();
    if (await keyModeOpt.isVisible().catch(() => false)) {
      await keyModeOpt.click();
    }
    const keySelect = await findUiSelectByOption(page, formScope, (o) => /id_ed25519_ui/.test(o.text) || /id_ed25519_ui/.test(o.value));
    if (keySelect && await keySelect.isVisible().catch(() => false)) {
      await selectUiOption(page, keySelect, { label: /id_ed25519_ui/ });
    } else {
      const keyInput = formScope.getByLabel(/私钥/).or(formScope.getByPlaceholder(/~\/\.ssh/)).first();
      if (await keyInput.isVisible().catch(() => false)) await keyInput.fill('~/.ssh/id_ed25519_ui');
    }

    const wdInput = formScope.getByLabel(/工作目录/).or(formScope.getByPlaceholder(/~\/workspace|工作目录/)).first();
    if (await wdInput.isVisible().catch(() => false)) {
      await wdInput.fill('~/workspace/app');
    }

    await formScope.getByRole('button', { name: /保存|确认|创建|添加/ }).last().click();

    // 2) 主机卡片展示别名、dev@10.88.0.1:22，点击「测试连通」展示探测结果
    const card = page.locator('section, div, li')
      .filter({ hasText: /GPU 开发机/ })
      .filter({ has: page.getByRole('button', { name: /测试连通/ }) })
      .last();
    await expect(card, '保存后应展示远程主机卡片').toBeVisible({ timeout: 10_000 });
    expect(await card.innerText()).toMatch(/dev@10\.88\.0\.1(:22)?/);

    await card.getByRole('button', { name: /测试连通/ }).first().click();
    await expect(card.getByText(/Linux|2\.1\.358|可达|已连通/).first(), '测试连通后卡片应展示探测结果').toBeVisible({ timeout: 12_000 });

    // 3) 点击「打开 SSH 终端」→ 自动展开右侧终端并新建「SSH · GPU 开发机」标签页
    await card.getByRole('button', { name: /打开 SSH 终端/ }).first().click();
    await expect(page.getByText(/SSH\s*·\s*GPU 开发机/).first(), '应自动展开终端面板并新建 SSH · GPU 开发机 标签页').toBeVisible({ timeout: 12_000 });

    // 4) 回到设置→网络删除主机：应用内危险确认框（取消保留，确认删除）
    await openSettingsNetwork(page);
    const card2 = page.locator('section, div, li')
      .filter({ hasText: /GPU 开发机/ })
      .filter({ has: page.getByRole('button', { name: /删除/ }) })
      .last();
    await card2.getByRole('button', { name: /删除/ }).first().click();

    const delDlg = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(delDlg, '删除远程主机须弹出应用内危险确认对话框').toBeVisible({ timeout: 8_000 });
    await delDlg.getByRole('button', { name: /取消/ }).first().click();
    await expect(card2).toBeVisible();

    await card2.getByRole('button', { name: /删除/ }).first().click();
    const delDlg2 = page.getByRole('alertdialog').or(page.getByRole('dialog')).last();
    await expect(delDlg2).toBeVisible();
    await delDlg2.getByRole('button', { name: /确认删除|删除|确认/ }).last().click();

    await expect.poll(async () => {
      const list = await srv.api('GET', '/api/remote-hosts');
      return list.json?.hosts?.length;
    }, { timeout: 10_000 }).toBe(0);
  } finally {
    await srv.stop();
  }
});

test('T25 [UI·手机端经公网登录、限速提示、网络设置只读态、退出登录与急停立即回登录页] （§5.2）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t25' });
  const pwd = await setStrongTunnelPassword(srv, 'R335!MobilePass#2026');
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-ui-t25-mob' });
  const started = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: 240 });
  expect(started.status).toBe(200);
  const tunnelHost = started.json.status.hostname;

  let currentCfIp = '203.0.113.251';
  const edgeProxy = await startTunnelEdgeProxy(srv.port, () => ({
    hostname: tunnelHost,
    cfIp: currentCfIp,
    scheme: 'https',
  }));

  try {
    // 预设跳过 onboarding 避免干扰手机登录页之后的主界面
    await srv.api('POST', '/api/onboarding/dismiss', { mode: 'dismiss' }).catch(() => {});
    await page.setViewportSize({ width: 390, height: 844 });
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

    // 1) 未登录访问公网隧道 → 呈现密码登录页
    await page.goto(edgeProxy.baseURL, { waitUntil: 'domcontentloaded' });
    const passInput = page.locator('input[type="password"]').first();
    const loginBtn = page.getByRole('button', { name: /登录|解锁|进入/ }).first();
    await expect(passInput, '未登录公网访问须先呈现密码登录页').toBeVisible({ timeout: 15_000 });
    await expect(loginBtn).toBeVisible();

    // 2) 连续输错 5 次，第 6 次展示限速剩余秒数提示
    for (let i = 1; i <= 6; i += 1) {
      await passInput.fill(`WrongMobile#${i}`);
      await loginBtn.click();
      await page.waitForTimeout(180);
    }
    await expect(page.getByText(/尝试过多|锁定|稍后再试|\d+\s*秒/).first(), '连错 5 次后第 6 次须展示限速锁定与剩余秒数').toBeVisible({ timeout: 8_000 });

    // 切一个新客户端 IP 用正确强口令成功登录
    currentCfIp = '203.0.113.252';
    await passInput.fill(pwd);
    await loginBtn.click();
    await expect(passInput, '正确强口令登录后应离开登录页进入主界面').toBeHidden({ timeout: 15_000 });

    // 3) 手机端进入「设置 → 网络」：仅显示本机管理只读说明，不提供隧道启停或 SSH 管理控制按钮；可见退出登录入口
    await openSettingsNetwork(page);
    const mobileNetText = await page.locator('body').innerText();
    expect(mobileNetText, '手机端网络设置须展示本机管理只读说明').toMatch(/仅限.*本机|电脑本机|本机管理|只读/);
    await expect(page.getByRole('button', { name: /开启公网隧道|紧急关停|新增主机/ })).toHaveCount(0);

    // 验证退出登录入口存在
    const logoutBtn = page.getByRole('button', { name: /退出登录|登出/ }).first();
    await expect(logoutBtn, '手机端登录后须提供退出登录入口').toBeVisible({ timeout: 8_000 });

    // 4) 电脑端触发紧急关停后，手机端立即断连并自动回到登录页，展示清晰中文提示（无报错循环）
    await srv.api('POST', '/api/tunnel/emergency-stop');
    await expect(page.locator('input[type="password"]').first(), '电脑端关停隧道后手机端须立即自动回到登录页').toBeVisible({ timeout: 15_000 });
    const disconnectText = await page.locator('body').innerText();
    expect(disconnectText, '断连回登录页应给出清晰中文提示').toMatch(/断开|过期|停用|关闭|重新登录|登录/);
  } finally {
    await edgeProxy.close();
    await srv.stop();
  }
});

test('T26 [UI·280px 窄宽与浅色/深色主题无溢出] 公网隧道与远程主机卡片在窄容器和明暗主题下布局完好（§5.1）', async ({ page }) => {
  const srv = await startIsolatedServer({ tag: 'ui-t26' });
  try {
    await setStrongTunnelPassword(srv, 'R335!NarrowTheme#2026');
    srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-narrow-layout-long-domain-check' });
    await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: 240 });
    await srv.api('POST', '/api/remote-hosts', {
      alias: '超长名称远程GPU计算集群开发主机节点01',
      host: 'gpu-cluster-node-01.internal.long-domain.example.com',
      port: 2222,
      username: 'longusername',
      authMode: 'agent',
      remoteWorkdir: '~/workspace/very-deep/project-directory',
    });

    await prepareApp(page, srv.baseURL);

    for (const mode of ['浅色', '深色']) {
      await page.setViewportSize({ width: 1360, height: 900 });
      await switchAppearanceMode(page, mode);
      await openSettingsNetwork(page);
      await page.setViewportSize({ width: 780, height: 840 });
      await page.waitForTimeout(150);

      const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(pageOverflow, `780px 窄视口(${mode}主题)页面不应产生横向溢出`).toBeLessThanOrEqual(2);

      // 分别将公网隧道卡片与远程主机卡片收窄至 280px 检查无溢出裁切
      const tunnelCard = page.locator('section, div')
        .filter({ hasText: /r335-narrow-layout-long-domain-check\.trycloudflare\.com/ })
        .filter({ has: page.getByRole('button', { name: /关闭隧道|紧急关停/ }) })
        .last();
      await expect(tunnelCard).toBeVisible({ timeout: 10_000 });
      const tunnelOverflow = await tunnelCard.evaluate((el) => {
        const prevW = el.style.width;
        const prevMax = el.style.maxWidth;
        el.style.width = '280px';
        el.style.maxWidth = '280px';
        const diff = el.scrollWidth - el.clientWidth;
        el.style.width = prevW;
        el.style.maxWidth = prevMax;
        return diff;
      });
      expect(tunnelOverflow, `280px 窄宽公网隧道卡片(${mode}主题)不应横向溢出`).toBeLessThanOrEqual(2);

      const sshCard = page.locator('section, div, li')
        .filter({ hasText: /超长名称远程GPU计算集群开发主机节点01/ })
        .filter({ has: page.getByRole('button', { name: /测试连通/ }) })
        .last();
      await expect(sshCard).toBeVisible({ timeout: 10_000 });
      const sshOverflow = await sshCard.evaluate((el) => {
        const prevW = el.style.width;
        const prevMax = el.style.maxWidth;
        el.style.width = '280px';
        el.style.maxWidth = '280px';
        const diff = el.scrollWidth - el.clientWidth;
        el.style.width = prevW;
        el.style.maxWidth = prevMax;
        return diff;
      });
      expect(sshOverflow, `280px 窄宽远程主机卡片(${mode}主题)不应横向溢出`).toBeLessThanOrEqual(2);
    }
  } finally {
    await srv.stop();
  }
});
