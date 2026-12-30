// r377-control-push-updates Playwright 双引擎 UI 黑盒验收测试（共 10 条：T13–T22）
// 仅依赖 .devflow/r377-control-push-updates-接口.md 对外契约：零内部源码导入、零内部层 mock、零条件跳过断言。
import {
  generateEd25519SpkiBase64,
  readAppVersion,
  startIsolatedServer,
  startTunnelEdgeProxy,
} from './helpers/harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  buildFeedSnapshot,
  ensureFrontendBuilt,
  expect,
  fulfillControlFeed,
  isControlDisabled,
  isSwitchChecked,
  localDateIso,
  openNotificationsSettingsTab,
  registerTeardown,
  test,
  urlMatchesPath,
} from './helpers/ui-helpers.mjs';
import { countVisibleNativeSelects } from '../ui-select-helper.mjs';

function bumpVersion(ver, part = 'patch', delta = 1) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(ver || '0.2.500'));
  const major = Number(m?.[1] ?? 0);
  const minor = Number(m?.[2] ?? 2);
  const patch = Number(m?.[3] ?? 500);
  if (part === 'major') return `${major + delta}.0.0`;
  if (part === 'minor') return `${major}.${minor + delta}.0`;
  return `${major}.${minor}.${patch + delta}`;
}

test('T13 [§4.1] 首页金句栏展示今日远程金句（纯文本），点击正文换句不写已读，刷新仍显示', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t13' });
  registerTeardown(page, () => srv.stop());

  const motdText = '春水初生，春林初盛 <b>纯文本</b>';
  const motdSource = '验收测试集';
  const dismissCalls = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/control-feed/dismiss')) {
      dismissCalls.push(req.postData());
    }
  });

  await bootApp(page, srv.base, {
    controlFeedHandler: (route) => fulfillControlFeed(route, buildFeedSnapshot({
      motd: {
        id: 'm-today',
        date: localDateIso(0),
        text: motdText,
        source: motdSource,
      },
    })),
  });

  const motdEl = page.getByText(motdText, { exact: false }).first();
  await expect(motdEl, '首页金句栏须展示匹配今日的远程金句原文（纯文本）').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(motdSource).first(), '首页金句栏须展示来源').toBeVisible();
  // 确认 HTML 标签未被解析为 DOM 元素
  const injectedB = await motdEl.locator('b').count();
  expect(injectedB, '金句必须按纯文本渲染，禁止解析 HTML 标签').toBe(0);

  // 点击金句正文换句：仅轮换本地诗池，不调用 dismiss
  await motdEl.click();
  await page.waitForTimeout(300);
  expect(dismissCalls, '点击金句正文换句不得写入已读 (POST /api/control-feed/dismiss)').toEqual([]);

  // 刷新页面后仍展示未隐藏的今日远程金句
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(
    page.getByText(motdText, { exact: false }).first(),
    '刷新后仍须展示未隐藏的今日远程金句',
  ).toBeVisible({ timeout: 10_000 });
});

test('T14 [§4.1/§3.5] 首页金句「隐藏此句」触发真实 dismiss 落盘并回退本地古诗词', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t14' });
  registerTeardown(page, () => srv.stop());

  const motdText = '云想衣裳花想容 R377隐藏测试';
  await bootApp(page, srv.base, {
    controlFeedHandler: async (route) => {
      // 从真实隔离后端读取已落盘 dismissed，模拟服务端过滤结果
      const real = await srv.api('GET', '/api/control-feed');
      const dismissed = real.json?.dismissed || { motd: [], announcement: [], release: [] };
      const hidden = dismissed.motd.includes('motd:m-hide-1');
      await fulfillControlFeed(route, buildFeedSnapshot({
        motd: hidden ? null : { id: 'm-hide-1', date: localDateIso(0), text: motdText, source: '测试集' },
        dismissed,
      }));
    },
  });

  await expect(page.getByText(motdText).first(), '隐藏前须展示远程金句').toBeVisible({ timeout: 10_000 });
  const hideBtn = page.getByRole('button', { name: /隐藏此句/ }).first();
  await expect(hideBtn, '金句栏须提供「隐藏此句」按钮').toBeVisible();

  const dismissReqPromise = page.waitForRequest((req) => (
    req.method() === 'POST' && urlMatchesPath(req.url(), '/api/control-feed/dismiss')
  ));
  const dismissResPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && urlMatchesPath(res.url(), '/api/control-feed/dismiss')
  ));
  await hideBtn.click();
  const dismissReq = await dismissReqPromise;
  const dismissRes = await dismissResPromise;

  expect(JSON.parse(dismissReq.postData() || '{}')).toEqual({ id: 'motd:m-hide-1' });
  expect(dismissRes.status()).toBe(200);
  await expect(page.getByText(motdText), '隐藏后远程金句须消失并回退本地古诗词').toHaveCount(0);

  // 验证真实隔离后端已持久化
  const verify = await srv.api('GET', '/api/control-feed');
  expect(verify.json.dismissed.motd).toContain('motd:m-hide-1');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="topbar"], [data-cgui="sidebar"]').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(motdText), '刷新后已隐藏的远程金句不得再出现').toHaveCount(0);
});

test('T15 [§4.3/§3.5] 公告条纯文本安全渲染（防 XSS）与关闭写入 ann:<id>', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t15' });
  registerTeardown(page, () => srv.stop());

  const annTitle = '静态源迁移通知';
  const annBody = '今晚 23:00 维护 <img src=x onerror="window.__r377Xss=1">';
  const annUrl = 'https://example.com/notice-r377';

  await bootApp(page, srv.base, {
    controlFeedHandler: async (route) => {
      const real = await srv.api('GET', '/api/control-feed');
      const dismissed = real.json?.dismissed || { motd: [], announcement: [], release: [] };
      const hidden = dismissed.announcement.includes('ann:a-warn-1');
      await fulfillControlFeed(route, buildFeedSnapshot({
        announcement: hidden ? null : {
          id: 'a-warn-1',
          level: 'warn',
          title: annTitle,
          body: annBody,
          url: annUrl,
          publishedAt: new Date().toISOString(),
        },
        dismissed,
      }));
    },
  });

  await expect(page.getByText(annTitle).first(), '公告标题须可见').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(annBody, { exact: false }).first(), '公告正文须按纯文本完整呈现').toBeVisible();
  const xssState = await page.evaluate(() => ({
    flag: window.__r377Xss || null,
    imgs: document.querySelectorAll('img[onerror]').length,
  }));
  expect(xssState, '公告内 HTML/onerror 不得被解析或执行').toEqual({ flag: null, imgs: 0 });

  // 找到包含公告标题的区域中的关闭按钮
  const annContainer = page.getByText(annTitle).first().locator('xpath=ancestor::*[self::aside or self::section or self::div][.//button][1]');
  const closeBtn = annContainer.getByRole('button', { name: /关闭|忽略|知道了|×|✕/ }).first();
  await expect(closeBtn, '公告条须提供关闭按钮').toBeVisible();

  const dismissReqPromise = page.waitForRequest((req) => (
    req.method() === 'POST' && urlMatchesPath(req.url(), '/api/control-feed/dismiss')
  ));
  const dismissResPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && urlMatchesPath(res.url(), '/api/control-feed/dismiss')
  ));
  await closeBtn.click();
  const dismissReq = await dismissReqPromise;
  const dismissRes = await dismissResPromise;

  expect(JSON.parse(dismissReq.postData() || '{}')).toEqual({ id: 'ann:a-warn-1' });
  expect(dismissRes.status()).toBe(200);
  await expect(page.getByText(annTitle), '关闭后公告须立即隐藏').toHaveCount(0);

  const verify = await srv.api('GET', '/api/control-feed');
  expect(verify.json.dismissed.announcement).toContain('ann:a-warn-1');
});

test('T16 [§4.2] 更新分级 minor 常规提示与 major 非模态亮点卡片（最多 5 条）及 release:<version> 忽略', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t16' });
  registerTeardown(page, () => srv.stop());

  const appVer = readAppVersion();
  const minorVer = bumpVersion(appVer, 'minor', 1);
  const majorVer = bumpVersion(appVer, 'major', 1);
  const highlights = ['亮点一', '亮点二', '亮点三', '亮点四', '亮点五'];
  let mode = 'minor';

  await bootApp(page, srv.base, {
    versionCheckResponse: {
      currentVersion: appVer,
      latestVersion: majorVer,
      hasUpdate: true,
      localBuild: true,
      assets: [],
    },
    controlFeedHandler: async (route) => {
      const real = await srv.api('GET', '/api/control-feed');
      const dismissed = real.json?.dismissed || { motd: [], announcement: [], release: [] };
      if (mode === 'minor') {
        await fulfillControlFeed(route, buildFeedSnapshot({
          release: {
            version: minorVer,
            level: 'minor',
            urgent: false,
            title: `常规版本 ${minorVer}`,
            summary: '常规体验优化摘要',
            highlights: [],
            url: 'https://example.com/release-minor',
            publishedAt: new Date().toISOString(),
          },
          dismissed,
        }));
        return;
      }
      const hidden = dismissed.release.includes(`release:${majorVer}`);
      await fulfillControlFeed(route, buildFeedSnapshot({
        release: hidden ? null : {
          version: majorVer,
          level: 'major',
          urgent: false,
          title: `重大版本 ${majorVer}`,
          summary: '全新架构升级摘要',
          highlights,
          url: 'https://example.com/release-major',
          publishedAt: new Date().toISOString(),
        },
        dismissed,
      }));
    },
  });

  // 1. minor 常规提示可见且非模态
  await expect(page.getByText(new RegExp(`常规版本 ${minorVer.replace(/\./g, '\\.')}|${minorVer.replace(/\./g, '\\.')}`)).first(), 'minor 常规更新提示须可见').toBeVisible({ timeout: 10_000 });
  expect(await page.locator('[aria-modal="true"]').count(), 'minor 更新提示须为非模态').toBe(0);

  // 2. major 非模态醒目卡片展示 5 条亮点并支持 release:<version> 忽略去重
  mode = 'major';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText(`重大版本 ${majorVer}`).first(), 'major 醒目卡片标题须可见').toBeVisible({ timeout: 10_000 });
  for (const h of highlights) {
    await expect(page.getByText(h).first(), `major 卡片须展示亮点「${h}」`).toBeVisible();
  }
  // 非模态要求：不得渲染阻塞性 modal dialog 遮蔽主输入
  expect(await page.locator('[aria-modal="true"]').count(), 'major 更新卡片须为非模态，不得使用 aria-modal="true"').toBe(0);

  const card = page.getByText(`重大版本 ${majorVer}`).first().locator('xpath=ancestor::*[self::aside or self::section or self::div][.//button][1]');
  const dismissBtn = card.getByRole('button', { name: /忽略|稍后|关闭|不再提示/ }).first();
  await expect(dismissBtn, 'major 更新卡片须支持忽略去重').toBeVisible();

  const dismissReqPromise = page.waitForRequest((req) => (
    req.method() === 'POST' && urlMatchesPath(req.url(), '/api/control-feed/dismiss')
  ));
  const dismissResPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && urlMatchesPath(res.url(), '/api/control-feed/dismiss')
  ));
  await dismissBtn.click();
  const dismissReq = await dismissReqPromise;
  const dismissRes = await dismissResPromise;
  expect(JSON.parse(dismissReq.postData() || '{}')).toEqual({ id: `release:${majorVer}` });
  expect(dismissRes.status()).toBe(200);

  const verify = await srv.api('GET', '/api/control-feed');
  expect(verify.json.dismissed.release).toContain(`release:${majorVer}`);
});

test('T17 [§4.2] 安全更新（无 minSafeVersion 与 urgent:true）均常驻置顶且强化紧急提示', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t17' });
  registerTeardown(page, () => srv.stop());

  const appVer = readAppVersion();
  const secVer = bumpVersion(appVer, 'patch', 9);
  let mode = 'plain-security';

  await bootApp(page, srv.base, {
    versionCheckResponse: {
      currentVersion: appVer,
      latestVersion: secVer,
      hasUpdate: true,
      localBuild: true,
      assets: [],
    },
    controlFeedHandler: (route) => fulfillControlFeed(route, buildFeedSnapshot({
      release: mode === 'plain-security'
        ? {
            version: secVer,
            level: 'security',
            urgent: false,
            title: '安全更新提醒',
            summary: `修复高危问题 ${secVer}`,
            highlights: [],
            url: 'https://example.com/security',
            publishedAt: new Date().toISOString(),
          }
        : {
            version: secVer,
            level: 'security',
            urgent: true,
            title: '紧急安全更新',
            summary: `立即升级以修复高危问题 ${secVer}`,
            highlights: [],
            url: 'https://example.com/security-urgent',
            publishedAt: new Date().toISOString(),
            minSafeVersion: bumpVersion(appVer, 'patch', 5),
          },
    })),
  });

  // 1. 普通 security（无 minSafeVersion）：仍常驻置顶
  await expect(page.getByText('安全更新提醒').first(), '普通 security 级更新须常驻置顶').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(`修复高危问题 ${secVer}`).first()).toBeVisible();

  // 2. urgent security（minSafeVersion > 本机版本）：额外强化紧急提示
  mode = 'urgent-security';
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText('紧急安全更新').first(), 'urgent:true 安全更新须强化紧急提示').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/紧急|立即升级/).first()).toBeVisible();
});

test('T18 [§4.2] 既有版本探测更高时仍保留远程 security 警示，本地定制构建隐藏一键覆盖升级按钮', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t18' });
  registerTeardown(page, () => srv.stop());

  const appVer = readAppVersion();
  const secVer = bumpVersion(appVer, 'patch', 9);
  const higherLatest = bumpVersion(appVer, 'patch', 19);

  await bootApp(page, srv.base, {
    versionCheckResponse: {
      currentVersion: appVer,
      latestVersion: higherLatest,
      hasUpdate: true,
      localBuild: true,
      assets: [],
    },
    controlFeedHandler: (route) => fulfillControlFeed(route, buildFeedSnapshot({
      release: {
        version: secVer,
        level: 'security',
        urgent: true,
        title: '重要安全更新合并测试',
        summary: '当前版本存在安全风险',
        highlights: [],
        url: 'https://example.com/security-merge',
        publishedAt: new Date().toISOString(),
        minSafeVersion: bumpVersion(appVer, 'patch', 4),
      },
    })),
  });

  await expect(page.getByText(/安全/).first(), '探测版本更高时仍须保留远程安全警示').toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(higherLatest, { exact: false }).first(), `须引导升级至最高版本 ${higherLatest}`).toBeVisible();
  // 本地定制构建严禁展示公开包一键覆盖升级按钮
  const oneClickUpgradeBtn = page.getByRole('button', { name: /一键升级|一键覆盖|立即自动更新/ });
  expect(await oneClickUpgradeBtn.count(), 'localBuild:true 时须隐藏公开包一键覆盖升级按钮').toBe(0);
});

test('T19 [§4.4/§3.3/§3.4] 设置中心「通知」页保存开关/URL/公钥、手动刷新并持久化，且零原生 <select>', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t19' });
  registerTeardown(page, () => srv.stop());

  const ed = generateEd25519SpkiBase64();
  await bootApp(page, srv.base);
  const modal = await openNotificationsSettingsTab(page);

  expect(await countVisibleNativeSelects(page, '[data-testid="settings-modal-panel"]'), '设置中心禁止使用原生 <select>').toBe(0);

  const toggle = modal.getByRole('switch').first();
  const textControls = modal.locator('input[type="url"], input[type="text"], textarea');
  const urlInput = textControls.nth(0);
  const keyInput = textControls.nth(1);
  const refreshBtn = modal.getByRole('button', { name: /立即刷新|刷新/ }).first();
  const saveBtn = modal.getByRole('button', { name: /保存/ }).first();

  await expect(toggle).toBeVisible();
  await expect(urlInput).toBeVisible();
  await expect(keyInput).toBeVisible();
  await expect(refreshBtn).toBeVisible();
  await expect(saveBtn, '「通知」页须提供保存按钮以提交配置').toBeVisible();

  expect(await isSwitchChecked(toggle), '默认总开关须为开启').toBe(true);

  // 填写合法 URL 与 Ed25519 SPKI 公钥并点击保存
  await urlInput.fill('https://feed.invalid/ui-saved.json');
  await keyInput.fill(ed.spkiBase64);

  const saveResPromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/control-feed')
  ), { timeout: 10_000 });
  await saveBtn.click();
  const saveRes = await saveResPromise;
  expect(saveRes.status()).toBe(200);
  const saveJson = await saveRes.json();
  expect(saveJson.enabled).toBe(true);
  expect(saveJson.customUrl).toBe('https://feed.invalid/ui-saved.json');
  expect(saveJson.hasTrustedPublicKey).toBe(true);

  // 刷新页面后持久化
  await page.reload({ waitUntil: 'domcontentloaded' });
  const modalAfter = await openNotificationsSettingsTab(page);
  expect(await isSwitchChecked(modalAfter.getByRole('switch').first()), '刷新后开关状态须保持开启').toBe(true);
  await expect(modalAfter.locator('input[type="url"], input[type="text"], textarea').nth(0))
    .toHaveValue('https://feed.invalid/ui-saved.json');

  // 点击立即刷新触发真实 POST /api/control-feed/refresh
  const refPromise = page.waitForResponse((res) => (
    res.request().method() === 'POST' && urlMatchesPath(res.url(), '/api/control-feed/refresh')
  ), { timeout: 10_000 });
  await modalAfter.getByRole('button', { name: /立即刷新|刷新/ }).first().click();
  const refRes = await refPromise;
  expect(refRes.status()).toBe(200);

  // 关闭总开关并保存，刷新页面确认保持关闭
  const toggleAfter = modalAfter.getByRole('switch').first();
  await toggleAfter.click();
  expect(await isSwitchChecked(toggleAfter), '点击后开关应切换为关闭').toBe(false);
  const saveOffPromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/control-feed')
  ), { timeout: 10_000 });
  await modalAfter.getByRole('button', { name: /保存/ }).first().click();
  const saveOffRes = await saveOffPromise;
  expect(saveOffRes.status()).toBe(200);
  const saveOffJson = await saveOffRes.json();
  expect(saveOffJson.enabled).toBe(false);
  expect(saveOffJson.customUrl).toBe('https://feed.invalid/ui-saved.json');

  await page.reload({ waitUntil: 'domcontentloaded' });
  const modalOff = await openNotificationsSettingsTab(page);
  expect(await isSwitchChecked(modalOff.getByRole('switch').first()), '刷新后开关状态须保持关闭').toBe(false);
});

test('T20 [§4.4/§3.3] 设置中心「通知」页提交非法内网 URL 展示脱敏错误且不回显原地址', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t20' });
  registerTeardown(page, () => srv.stop());

  allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 400/i);

  await bootApp(page, srv.base);
  const modal = await openNotificationsSettingsTab(page);
  const urlInput = modal.locator('input[type="url"], input[placeholder*="https://"], input[type="text"]').first();
  await urlInput.fill('http://127.0.0.1/secret-bad.json');

  const putPromise = page.waitForResponse((res) => (
    res.request().method() === 'PUT' && urlMatchesPath(res.url(), '/api/prefs/control-feed')
  ), { timeout: 10_000 });

  const saveBtn = modal.getByRole('button', { name: /保存/ }).first();
  await expect(saveBtn, '修改自定义源后须可触发保存').toBeVisible();
  await saveBtn.click();
  const putRes = await putPromise;
  expect(putRes.status()).toBe(400);
  const errBody = await putRes.text();
  expect(errBody).toContain('INVALID_FEED_URL');
  expect(errBody).not.toContain('127.0.0.1');
  expect(errBody).not.toContain('secret-bad');
});

test('T21 [§4.4/§3.1/§3.2] 公网受限模式（standard / readonly-approve）禁用编辑刷新并隐藏地址明文', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t21', enableFakeCloudflared: true });
  registerTeardown(page, () => srv.stop());

  const secretUrl = 'https://feed.invalid/ui-secret-99.json';
  await srv.api('PUT', '/api/prefs/control-feed', {
    enabled: true,
    customUrl: secretUrl,
  });

  allowExpectedConsoleError(page, /Failed to load resource: the server responded with a status of 403/i);
  allowExpectedConsoleError(page, /net::ERR_CONNECTION_REFUSED/i);
  allowExpectedConsoleError(page, /Failed to load resource: Could not connect to the server\./i);
  allowExpectedConsoleError(page, /WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/ws' failed/i);

  for (const profile of ['standard', 'readonly-approve']) {
    const tun = await srv.startTunnelAndLogin(profile, `r377-ui-${profile}`, 'R377!UiSec#2026', '203.0.113.79');
    const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: '203.0.113.79', cookie: tun.cookie });
    try {
      await bootApp(page, edge.base);
      const modal = await openNotificationsSettingsTab(page);
      const bodyText = await modal.innerText();
      expect(bodyText, `${profile} 不得泄露自定义源域名`).not.toContain('feed.invalid');
      expect(bodyText, `${profile} 不得泄露自定义源路径`).not.toContain('ui-secret-99');

      const toggle = modal.getByRole('switch').first();
      const urlInput = modal.locator('input[type="url"], input[placeholder*="https://"], input[type="text"]').first();
      const refreshBtn = modal.getByRole('button', { name: /立即刷新|刷新/ }).first();

      expect(await isControlDisabled(toggle), `${profile} 总开关须禁用`).toBe(true);
      await expect(urlInput, `${profile} 地址输入框须为空`).toHaveValue('');
      expect(await isControlDisabled(urlInput), `${profile} 地址输入框须禁用`).toBe(true);
      expect(await isControlDisabled(refreshBtn), `${profile} 立即刷新按钮须禁用`).toBe(true);
    } finally {
      await edge.close();
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  }
});

test('T22 [§4.4] 鉴权未解析态（挂起 /api/auth-status）下设置中心「通知」页 Fail-Closed 禁用且不泄密', async ({ page }) => {
  ensureFrontendBuilt();
  const srv = await startIsolatedServer({ tag: 'ui-t22' });
  registerTeardown(page, () => srv.stop());

  await srv.api('PUT', '/api/prefs/control-feed', {
    enabled: true,
    customUrl: 'https://feed.invalid/pending-auth-secret.json',
  });

  // 挂起 /api/auth-status，保持前端处于鉴权未解析态
  let releaseAuth = null;
  await page.route((url) => urlMatchesPath(url.toString(), '/api/auth-status'), async (route) => {
    await new Promise((resolve) => { releaseAuth = resolve; });
    await route.continue().catch(() => {});
  });
  registerTeardown(page, async () => { if (releaseAuth) releaseAuth(); });

  await bootApp(page, srv.base);
  const modal = await openNotificationsSettingsTab(page);
  const bodyText = await modal.innerText();
  expect(bodyText, '鉴权未解析态不得泄露自定义地址明文').not.toContain('pending-auth-secret');

  const toggle = modal.getByRole('switch').first();
  const urlInput = modal.locator('input[type="url"], input[placeholder*="https://"], input[type="text"]').first();
  const refreshBtn = modal.getByRole('button', { name: /立即刷新|刷新/ }).first();

  expect(await isControlDisabled(toggle), '鉴权未解析态总开关须 Fail-Closed 禁用').toBe(true);
  expect(await isControlDisabled(urlInput), '鉴权未解析态地址输入框须 Fail-Closed 禁用').toBe(true);
  expect(await isControlDisabled(refreshBtn), '鉴权未解析态立即刷新按钮须 Fail-Closed 禁用').toBe(true);
});
